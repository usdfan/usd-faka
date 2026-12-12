use super::{actor_id, fulfillment, host, text, Response, Store};
use serde_json::{json, Value};

// Use the payment clock for order status and the admin list. Legacy entries may lack expired_at.
const TTL_MINUTES: i64 = 30;

pub(super) fn remaining_sql() -> String {
    format!(
        "TIMESTAMPDIFF(SECOND, NOW(), COALESCE(p.expired_at,
        DATE_ADD(o.created_at, INTERVAL {TTL_MINUTES} MINUTE))) AS remaining_seconds"
    )
}

pub(super) fn order_phase(row: &Value) -> &'static str {
    let expired = row["remaining_seconds"].as_i64().is_some_and(|n| n <= 0);
    match row["status"].as_i64() {
        Some(3) => "refunded",
        Some(1) => "paid",
        Some(2) if expired => "expired",
        Some(2) => "cancelled",
        None if row["code"].is_string() => "paid",
        _ if row["kind"] == "failed" => "failed",
        _ if expired => "expired",
        Some(0) => "pending",
        _ => "creating",
    }
}

// The displayed symbol is a property of the payment method, independent of settlement.
fn symbol(gateway: &str, subtype: &str, name: &str) -> &'static str {
    if matches!(gateway, "alipay" | "alipay_page")
        || (gateway == "epay" && subtype.eq_ignore_ascii_case("alipay"))
        || (gateway == "epay"
            && subtype.is_empty()
            && (name.contains("支付宝") || name.to_ascii_lowercase().contains("alipay")))
    {
        "¥"
    } else {
        "$"
    }
}

pub(super) fn describe(row: &mut Value) {
    // An option can be renamed or removed at any time. Use the original payment context.
    let context = row
        .as_object_mut()
        .and_then(|r| r.remove("payment_context"))
        .and_then(|v| serde_json::from_str::<Value>(text(&v)).ok())
        .unwrap_or_default();
    row["symbol"] = json!(symbol(
        text(&row["gateway"]),
        text(&context["epay_type"]),
        text(&row["method_name"])
    ));
    row["phase"] = json!(order_phase(row));
}

// The host accepts DECIMAL(10,2). Normalize without making a floating point round trip.
pub(super) fn amount(raw: &str) -> Option<String> {
    let (whole, fraction) = raw.split_once('.').unwrap_or((raw, "00"));
    if whole.is_empty()
        || fraction.is_empty()
        || fraction.len() > 2
        || !whole
            .bytes()
            .chain(fraction.bytes())
            .all(|c| c.is_ascii_digit())
    {
        return None;
    }
    let whole = whole.parse::<u64>().ok()?;
    let cents = fraction.parse::<u64>().ok()? * if fraction.len() == 1 { 10 } else { 1 };
    if whole > 99_999_999 || (whole == 0 && cents == 0) {
        return None;
    }
    Some(format!("{whole}.{cents:02}"))
}

pub(super) fn channels() -> Response {
    let mut result = json!({});
    let channels = host("payment.channels", json!({}))?;
    for row in channels.as_array().ok_or("读取支付通道失败")? {
        let key = text(&row["channel"]);
        // Only web channels whose instructions are a QR payload or a checkout URL.
        if matches!(
            key,
            "alipay" | "alipay_page" | "wechat" | "wechat_jsapi" | "epay" | "hupijiao"
        ) {
            result[key] = row["name"].clone();
        }
    }
    Ok(result)
}

fn method(row: &Value, channels: &Value) -> Option<Value> {
    let gateway = text(&row["gateway"]);
    let default_name = channels.get(gateway)?.as_str()?;
    let mut name = text(&row["name"]);
    if name.is_empty() {
        name = default_name;
    }
    if name.is_empty() || name.chars().count() > 128 {
        return None;
    }
    let price = amount(text(&row["price"]))?;
    let mut unit = "CNY";
    let mut subtype = "";
    if gateway == "epay" {
        unit = match text(&row["unit"]) {
            "" | "CNY" => "CNY",
            value @ ("USDT/USDC" | "USDC" | "USDT") => value,
            _ => return None,
        };
        subtype = match text(&row["epay_mode"]) {
            "" | "aggregate" => "",
            value @ ("alipay" | "wxpay") => value,
            "custom" => {
                let value = text(&row["epay_custom"]);
                if value.is_empty() || value.len() > 64 || value.contains(char::is_whitespace) {
                    return None;
                }
                value
            }
            _ => return None,
        };
    }
    // A stale browser selection must not silently accept a new price or another gateway.
    let key = json!([name, gateway, subtype, price, unit]).to_string();
    Some(json!({
        "key":key, "name":name, "gateway":gateway, "subtype":subtype,
        "unit":unit, "amount":price, "symbol":symbol(gateway,subtype,name), "description":text(&row["description"]),
        "icon":text(&row["icon"]), "color":text(&row["color"])
    }))
}

pub(super) fn methods() -> Result<Vec<Value>, String> {
    let settings = host(
        "options.module.get",
        json!({"keys":["usd_faka_actor","usd_faka_methods"]}),
    )?;
    if actor_id(&settings["usd_faka_actor"]).is_none() {
        return Ok(vec![]);
    }
    let mut rows = settings["usd_faka_methods"].clone();
    if let Some(raw) = rows.as_str() {
        rows = serde_json::from_str(raw).unwrap_or(Value::Null);
    }
    let channels = channels()?;
    Ok(rows
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|r| method(r, &channels))
        .collect())
}

fn valid_email(email: &str) -> bool {
    if email.is_empty() {
        return true;
    }
    if email.len() > 254 || !email.is_ascii() {
        return false;
    }
    let Some((local, domain)) = email.split_once('@') else {
        return false;
    };
    !local.is_empty()
        && local.len() <= 64
        && !local.starts_with('.')
        && !local.ends_with('.')
        && !local.contains("..")
        && local
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._+-".contains(&b))
        && domain.contains('.')
        && domain.split('.').all(|label| {
            !label.is_empty()
                && label.len() <= 63
                && !label.starts_with('-')
                && !label.ends_with('-')
                && label
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'-')
        })
}

fn valid_token(token: &str) -> bool {
    token.len() == 64
        && token
            .bytes()
            .all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase())
}

fn payment_request(input: &Value, method: &Value, order_no: &str) -> Value {
    let mut extra = json!({});
    if !text(&method["subtype"]).is_empty() {
        extra["epay_type"] = method["subtype"].clone();
    }
    json!({
        "order_no":order_no, "user_id":input["user_id"], "client_ip":input["client_ip"],
        "gateway":method["gateway"], "amount":method["amount"], "subject":"论坛注册邀请码",
        "extra":extra, "mobile":input["params"]["mobile"]=="1", "expires_in":TTL_MINUTES
    })
}

fn limit_orders(ip: &str) -> Result<(), String> {
    if ip.is_empty() {
        return Ok(());
    }
    let count = host(
        "cache.eval",
        json!({
            "keys":[format!("usd-faka:checkout:{ip}")],
            "script":"local n=redis.call('INCR',KEYS[1]); if n==1 then redis.call('EXPIRE',KEYS[1],60) end; return n"
        }),
    )?;
    if count.as_u64().unwrap_or(0) > 10 {
        return Err("下单过于频繁，请稍后再试".into());
    }
    Ok(())
}

pub(super) fn create(db: &Store, input: &Value) -> Response {
    let params = &input["params"];
    let token = text(&params["token"]);
    let email = text(&params["email"]);
    if !valid_token(token) {
        return Err("请刷新页面后重试".into());
    }
    if !valid_email(email) {
        return Err("请检查收件邮箱".into());
    }

    // A retried submission uses its original receipt, even if the site changed the price.
    if let Some(existing) = find(db, token)? {
        return Ok(existing);
    }
    let selected = methods()?
        .into_iter()
        .find(|m| m["key"] == params["method"])
        .ok_or("支付选项或价格已变动，请刷新后重新选择")?;
    limit_orders(text(&input["client_ip"]))?;
    let random = host("random.bytes", json!({"length":14}))?;
    let suffix = text(&random["hex"]);
    if suffix.len() != 28 {
        return Err("订单号生成失败".into());
    }
    let number = format!("FK{suffix}");
    let sql = format!("INSERT INTO {} (order_no, receipt_hash, buyer_id, method_name, gateway, amount, unit, email)
        VALUES (?, UNHEX(SHA2(?,256)), ?, ?, ?, ?, ?, ?)", db.orders);
    let inserted = host(
        "db.execute",
        json!({
            "sql":sql, "params":[number,token,input["user_id"],selected["name"],selected["gateway"],
            selected["amount"],selected["unit"],email]
        }),
    );
    if inserted.is_err() {
        return find(db, token)?.ok_or_else(|| "创建订单失败，请稍后再试".into());
    }
    let result = host("payment.create", payment_request(input, &selected, &number));
    let instruction = match result {
        Ok(v)
            if v["order_no"] == number
                && matches!(text(&v["kind"]), "qrcode" | "redirect")
                && !text(&v["url"]).is_empty() =>
        {
            v
        }
        _ => {
            host(
                "db.execute",
                json!({
                    "sql":format!("UPDATE {} SET kind='failed' WHERE order_no=? AND code IS NULL",db.orders),
                    "params":[number]
                }),
            )?;
            return Err("收银台创建失败，请检查该支付通道是否支持当前买家，或换一种方式".into());
        }
    };
    host(
        "db.execute",
        json!({
            "sql":format!("UPDATE {} SET kind=?, pay_url=? WHERE order_no=? AND code IS NULL",db.orders),
            "params":[instruction["kind"],instruction["url"],number]
        }),
    )?;
    find(db, token)?.ok_or_else(|| "请在订单历史中查询结果".into())
}

// Only the receipt can reveal an order. Neither the order number nor the email grants access.
fn read_orders(db: &Store, tokens: &[String]) -> Response {
    let placeholders = vec!["UNHEX(SHA2(?,256))"; tokens.len()].join(",");
    let sql = format!(
        "SELECT o.order_no, o.method_name, o.gateway, o.amount, o.unit, o.created_at, o.kind,
        o.pay_url, o.code, o.mail_state, o.email<>'' AS wants_mail, p.status, p.expired_at,
        p.biz_data AS payment_context, {},
        CASE {} END AS receipt_index
        FROM {} o LEFT JOIN {} p ON o.order_no=p.order_no
        WHERE o.receipt_hash IN ({placeholders}) ORDER BY o.created_at DESC, o.order_no DESC",
        remaining_sql(),
        (0..tokens.len())
            .map(|i| format!("WHEN o.receipt_hash=UNHEX(SHA2(?,256)) THEN {i}"))
            .collect::<Vec<_>>()
            .join(" "),
        db.orders,
        db.payments
    );
    let params = [tokens, tokens].concat();
    let mut rows = host("db.query", json!({"sql":sql,"params":params}))?;
    for row in rows.as_array_mut().ok_or("订单查询失败")? {
        if row["status"].is_null() && row["code"].is_string() {
            row["status"] = json!(1);
        }
        if row["status"] != 1 {
            row["code"] = Value::Null;
        }
        describe(row);
        if row["phase"] != "pending" {
            row["pay_url"] = Value::Null;
        }
    }
    Ok(rows)
}

fn find(db: &Store, token: &str) -> Result<Option<Value>, String> {
    let rows = read_orders(db, &[token.to_owned()])?;
    Ok(rows.get(0).cloned())
}

pub(super) fn history(db: &Store, params: &Value) -> Response {
    let tokens: Vec<String> =
        serde_json::from_str(text(&params["tokens"])).map_err(|_| "取码凭证无效")?;
    if tokens.is_empty() || tokens.len() > 10 || !tokens.iter().all(|t| valid_token(t)) {
        return Err("取码凭证无效".into());
    }
    read_orders(db, &tokens)
}

pub(super) fn status(db: &Store, params: &Value) -> Response {
    let token = text(&params["token"]);
    if !valid_token(token) {
        return Err("缺少取码凭证".into());
    }
    let row = find(db, token)?.ok_or("未找到该订单")?;
    if row["code"].is_string() || row["status"] == 3 || row["status"] == 2 {
        return Ok(row);
    }
    let order_no = text(&row["order_no"]);
    // Limit gateway refreshes across concurrent tabs. The trusted fulfillment event works independently.
    let refresh = host(
        "cache.command",
        json!({
            "command":"SET", "keys":[format!("usd-faka:query:{order_no}")], "args":["1","EX","3","NX"]
        }),
    )?;
    if refresh != "OK" {
        return Ok(row);
    }
    let payment = host("payment.query", json!({"order_no":order_no}))?;
    if payment["order_no"] != order_no {
        return Err("订单号不匹配".into());
    }
    if payment["paid"] == true && payment["status"] == 1 {
        // The host retries fulfillment independently. Keep a committed code visible on mail failure.
        let _ = fulfillment::deliver(db, &payment);
    }
    find(db, token)?.ok_or_else(|| "未找到该订单".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn currency_symbol_tracks_the_original_channel() {
        for (gateway, kind, name, expected) in [
            ("alipay", "", "扫码", "¥"),
            ("alipay_page", "", "收银台", "¥"),
            ("epay", "alipay", "扫码", "¥"),
            ("epay", "", "支付宝", "¥"),
            ("epay", "", "USDT/USDC支付", "$"),
            ("epay", "wxpay", "微信", "$"),
            ("wechat", "", "微信支付", "$"),
            ("hupijiao", "", "卡支付", "$"),
        ] {
            let mut row = json!({"gateway":gateway,"method_name":name,"unit":"CNY","amount":"8.88",
                "payment_context":json!({"epay_type":kind}).to_string()});
            describe(&mut row);
            assert_eq!(row["symbol"], expected);
            assert!(row.get("payment_context").is_none());
            assert_eq!(row["amount"], "8.88");
            assert_eq!(row["unit"], "CNY");
        }
    }

    #[test]
    fn distinguish_deadlines_and_late_settlements() {
        for (status, seconds, expected) in [
            (0, 1, "pending"),
            (0, 0, "expired"),
            (2, -1, "expired"),
            (2, 20, "cancelled"),
            (1, -5, "paid"),
            (3, -5, "refunded"),
        ] {
            assert_eq!(
                order_phase(&json!({"status":status,"remaining_seconds":seconds})),
                expected
            );
        }
        assert_eq!(
            order_phase(&json!({"status":null,"kind":"failed"})),
            "failed"
        );
        assert_eq!(order_phase(&json!({"status":null,"code":"TEST"})), "paid");
    }

    #[test]
    fn decimal_prices_only() {
        for raw in ["0", "-1", "0.009", ".99", "1e2", "100000000", "8.8.8", ""] {
            assert_eq!(amount(raw), None);
        }
        assert_eq!(amount("08.8").as_deref(), Some("8.80"));
        assert_eq!(amount("0.01").as_deref(), Some("0.01"));
    }

    #[test]
    fn price_and_type_come_from_saved_option() {
        let mut config = json!({"gateway":"epay","name":"USDT/USDC支付","price":"8.88",
            "unit":"USDT/USDC","epay_mode":"aggregate"});
        let enabled = json!({"epay":"易支付"});
        let option = method(&config, &enabled).unwrap();
        let input = json!({"user_id":0,"params":{"amount":"0.01","epay_type":"alipay"}});
        let request = payment_request(&input, &option, "FK123");
        assert_eq!(request["amount"], "8.88");
        assert_eq!(request["expires_in"], 30);
        assert_eq!(request["user_id"], 0);
        assert_eq!(request["extra"], json!({}));
        assert!(method(&config, &json!({})).is_none());
        config["epay_mode"] = json!("wxpay");
        let changed = method(&config, &enabled).unwrap();
        assert_ne!(changed["key"], option["key"]);
        assert_eq!(
            payment_request(&input, &changed, "FK123")["extra"]["epay_type"],
            "wxpay"
        );
    }

    #[test]
    fn optional_email_must_have_one_recipient() {
        assert!(valid_email("") && valid_email("buyer+tag@example.org"));
        assert!(!valid_email("user@example.org,other@example.org"));
        assert!(!valid_email("buyer@example.org\r\nBcc:example.org"));
    }
}
