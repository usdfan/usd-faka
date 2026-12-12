use serde_json::{json, Value};

mod checkout;
mod fulfillment;
#[cfg(test)]
mod tests;

type Response = Result<Value, String>;

#[cfg(target_arch = "wasm32")]
mod wasm {
    wit_bindgen::generate!({ path: "wit", world: "runtime" });
    struct Module;
    impl exports::lightsns::module::guest::Guest for Module {
        fn handle(event: String, input: String) -> Result<String, String> {
            let data = serde_json::from_str(&input).map_err(|e| e.to_string())?;
            super::dispatch(&event, &data).map(|result| result.to_string())
        }
    }
    export!(Module);

    pub(super) fn call(op: &str, input: &str) -> Result<String, String> {
        lightsns::module::host::call(op, input)
    }
}

#[cfg(target_arch = "wasm32")]
fn host(op: &str, input: Value) -> Response {
    let raw = wasm::call(op, &input.to_string())?;
    let mut envelope: Value = serde_json::from_str(&raw).map_err(|e| e.to_string())?;
    if envelope["ok"] == true {
        Ok(envelope["data"].take())
    } else {
        Err(envelope["message"]
            .as_str()
            .unwrap_or("宿主操作失败")
            .to_owned())
    }
}

#[cfg(all(test, not(target_arch = "wasm32")))]
use tests::host;

fn text(value: &Value) -> &str {
    value.as_str().unwrap_or("").trim()
}

struct Store {
    orders: String,
    invites: String,
    payments: String,
}

impl Store {
    fn open() -> Result<Self, String> {
        let prefix = host("db.prefix", json!({}))?;
        let prefix = prefix.as_str().ok_or("缺少数据库前缀")?;
        if !prefix
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || c == b'_')
        {
            return Err("数据表前缀无效".into());
        }
        Ok(Self {
            orders: format!("{prefix}usd_faka_orders"),
            invites: format!("{prefix}invite_code"),
            payments: format!("{prefix}pay"),
        })
    }

    fn install(&self) -> Response {
        let sql = format!(
            "CREATE TABLE IF NOT EXISTS {} (
            order_no VARCHAR(32) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
            receipt_hash BINARY(32) NOT NULL UNIQUE,
            buyer_id BIGINT UNSIGNED NOT NULL,
            method_name VARCHAR(128) NOT NULL,
            gateway VARCHAR(32) NOT NULL,
            amount DECIMAL(10,2) NOT NULL,
            unit VARCHAR(16) NOT NULL,
            email VARCHAR(254) NOT NULL,
            kind VARCHAR(16) NOT NULL DEFAULT '',
            pay_url TEXT,
            code VARCHAR(191) NULL,
            mail_state VARCHAR(12) NOT NULL DEFAULT 'none',
            mail_started_at DATETIME NULL,
            created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
            KEY recent (created_at, order_no)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4",
            self.orders
        );
        host("db.execute", json!({"sql":sql}))?;
        Ok(Value::Null)
    }

    fn admin_orders(&self, params: &Value) -> Response {
        let page = text(&params["page"])
            .parse::<u32>()
            .unwrap_or(1)
            .clamp(1, 1_000_000);
        let search = text(&params["search"]);
        let mut binds = vec![];
        let filter = if search.is_empty() {
            ""
        } else {
            binds = vec![search, search, search];
            "WHERE o.order_no = ? OR o.email = ? OR o.code = ?"
        };
        // Use the host's current status, including orders closed or refunded after the buyer left.
        let sql = format!(
            "SELECT o.order_no, o.created_at, o.email, o.amount, o.unit,
                o.method_name, o.gateway, o.code, o.mail_state, o.kind, p.status,
                p.biz_data AS payment_context, {}
            FROM {} o LEFT JOIN {} p ON p.order_no = o.order_no
            {filter} ORDER BY o.created_at DESC, o.order_no DESC LIMIT 21 OFFSET {}",
            checkout::remaining_sql(),
            self.orders,
            self.payments,
            (page - 1) * 20
        );
        let mut rows = host("db.query", json!({"sql":sql, "params": binds}))?;
        let rows = rows.as_array_mut().ok_or("读取订单失败")?;
        for row in rows.iter_mut() {
            checkout::describe(row);
        }
        Ok(json!({"rows": &rows[..rows.len().min(20)], "page":page, "more":rows.len()>20}))
    }
}

fn actor_id(value: &Value) -> Option<u64> {
    value
        .as_u64()
        .or_else(|| text(value).parse().ok())
        .filter(|id| *id != 0)
}

fn dispatch(event: &str, input: &Value) -> Response {
    match event {
        "install" | "enable" | "update" if input["lifecycle"] == event => Store::open()?.install(),
        "disable" | "uninstall" => Ok(Value::Null),
        "settings.options" => Ok(json!({"gateway":checkout::channels()?})),
        "catalog" => Ok(json!({"methods": checkout::methods()?})),
        "checkout" => checkout::create(&Store::open()?, input),
        "status" => checkout::status(&Store::open()?, &input["params"]),
        "history" => checkout::history(&Store::open()?, &input["params"]),
        "payment.fulfill" => {
            fulfillment::deliver(&Store::open()?, &input["payment"])?;
            Ok(json!({}))
        }
        "admin.page" | "orders" => {
            if input["from_admin"] != true || input["is_admin"] != true {
                return Err("无权查看订单".into());
            }
            Store::open()?.admin_orders(&input["params"])
        }
        _ => Err("未知操作".into()),
    }
}
