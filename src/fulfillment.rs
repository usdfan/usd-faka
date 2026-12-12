use super::{actor_id, checkout::amount, host, text, Response, Store};
use serde_json::{json, Value};

fn check_payment(payment: &Value, order: &Value) -> Result<(), String> {
    if payment["paid"] != true || payment["status"] != 1 || payment["trade_field"] != "module" {
        return Err("未确认模块收款".into());
    }
    let biz: Value =
        serde_json::from_str(text(&payment["biz_data"])).map_err(|_| "订单归属无效")?;
    if biz["module"] != "usd-faka"
        || order["buyer_id"] != payment["user_id"]
        || order["gateway"] != payment["gateway"]
        || order["order_no"] != payment["order_no"]
        || amount(text(&payment["amount"])).as_deref() != Some(text(&order["amount"]))
    {
        return Err("付款信息与购码订单不符".into());
    }
    Ok(())
}

fn generate(db: &Store, tx: &str, number: &str) -> Result<String, String> {
    // admin.call commits separately. Recover a previous successful call if its response was lost.
    let note = format!("usd-faka/{number}");
    let existing = host(
        "db.query",
        json!({
            "sql":format!("SELECT code FROM {} WHERE note=? LIMIT 2",db.invites),
            "params":[note],"tx":tx
        }),
    )?;
    let codes = existing.as_array().ok_or("查询邀请码失败")?;
    if codes.len() > 1 {
        return Err("订单关联了多个邀请码，请核对备注".into());
    }
    if let Some(row) = codes.first() {
        return row["code"]
            .as_str()
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .ok_or_else(|| "已生成的邀请码为空".into());
    }
    let actor = host("options.module.get", json!({"key":"usd_faka_actor"}))?;
    let actor = actor_id(&actor).ok_or("请配置发码账号")?;
    let result = host(
        "admin.call",
        json!({
            "route":"InviteCode/Generate", "actor_id":actor,
            "params":{"count":1,"note":note}
        }),
    )?;
    if result["ok"] != true {
        return Err(format!("论坛发码失败：{}", text(&result["msg"])));
    }
    let code = text(&result["data"]["codes"][0]);
    if code.is_empty() {
        return Err("论坛未返回邀请码".into());
    }
    Ok(code.to_owned())
}

fn issue_locked(db: &Store, tx: &str, payment: &Value) -> Response {
    let number = text(&payment["order_no"]);
    let orders = host(
        "db.query",
        json!({
            "sql":format!("SELECT order_no, buyer_id, gateway, amount, email, code, mail_state
                FROM {} WHERE order_no=? FOR UPDATE",db.orders),
            "params":[number],"tx":tx
        }),
    )?;
    let mut order = orders.get(0).cloned().ok_or("购码订单不存在")?;
    check_payment(payment, &order)?;
    if order["code"].is_null() {
        let code = generate(db, tx, number)?;
        let result = host(
            "db.execute",
            json!({
                "sql":format!("UPDATE {} SET code=?, pay_url=NULL WHERE order_no=? AND code IS NULL",db.orders),
                "params":[code,number],"tx":tx
            }),
        )?;
        if result["affected"] != 1 {
            return Err("保存邀请码失败".into());
        }
        order["code"] = json!(code);
    }
    Ok(order)
}

fn send_mail(db: &Store, order: &Value) -> Result<(), String> {
    if text(&order["email"]).is_empty() || order["mail_state"] == "sent" {
        return Ok(());
    }
    let number = text(&order["order_no"]);
    // Claim delivery after committing the code. A crashed sender can be retried by the host.
    let claim = host(
        "db.execute",
        json!({
            "sql":format!("UPDATE {} SET mail_state='sending', mail_started_at=NOW()
            WHERE order_no=? AND (mail_state IN ('none','failed')
                OR (mail_state='sending' AND mail_started_at < NOW() - INTERVAL 5 MINUTE))",db.orders),
            "params":[number]
        }),
    )?;
    if claim["affected"] != 1 {
        return Err("邀请码邮件正在发送，稍后复查".into());
    }
    let code = text(&order["code"])
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;");
    let body = format!("<p>你的论坛注册邀请码是 <strong>{code}</strong></p><p>请妥善保管，在注册时填写。订单号 {number}</p>");
    let result = host(
        "notice.mail",
        json!({"to":order["email"],"subject":"你的论坛注册邀请码","body":body}),
    );
    let state = if result.is_ok() { "sent" } else { "failed" };
    host(
        "db.execute",
        json!({
            "sql":format!("UPDATE {} SET mail_state=? WHERE order_no=? AND mail_state='sending'",db.orders),
            "params":[state,number]
        }),
    )?;
    result
        .map(|_| ())
        .map_err(|_| "发码已完成，请检查站点邮件服务".into())
}

pub(super) fn deliver(db: &Store, payment: &Value) -> Result<(), String> {
    if text(&payment["order_no"]).is_empty() {
        return Err("缺少支付订单".into());
    }
    let begin = host("db.begin", json!({}))?;
    let tx = begin["tx"]
        .as_str()
        .filter(|v| !v.is_empty())
        .ok_or("无法开启事务")?;
    let order = match issue_locked(db, tx, payment) {
        Ok(order) => {
            host("db.commit", json!({"tx":tx}))?;
            order
        }
        Err(error) => {
            let _ = host("db.rollback", json!({"tx":tx}));
            return Err(error);
        }
    };
    send_mail(db, &order)
}
