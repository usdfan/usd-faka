use super::*;
use std::cell::RefCell;

// Simulate a separate host commit for InviteCode/Generate and a failure before our UPDATE.
#[derive(Default)]
struct Site {
    code: Option<String>,
    generated: bool,
    fail_write: bool,
    mail: String,
    sent: usize,
    locked: bool,
}

thread_local! {
    static SITE: RefCell<Site> = RefCell::new(Site::default());
}

pub(super) fn host(op: &str, args: Value) -> Response {
    SITE.with(|state| {
        let mut site=state.borrow_mut();
        let sql=text(&args["sql"]);
        match op {
            "payment.channels" => Ok(json!([
                {"channel":"alipay","name":"支付宝"},
                {"channel":"alipay_page","name":"支付宝跳转"},
                {"channel":"epay","name":"易支付"},
                {"channel":"wechat_mini","name":"微信小程序"}
            ])),
            "db.prefix" => Ok(json!("test_")),
            "db.begin" => Ok(json!({"tx":"txn"})),
            "db.commit" | "db.rollback" => {
                assert_eq!(args["tx"],"txn");
                site.locked=false;
                Ok(Value::Null)
            }
            "db.query" if sql.contains("FOR UPDATE") => {
                assert_eq!(args["tx"],"txn");
                site.locked=true;
                Ok(json!([{"order_no":"FK123","buyer_id":0,"gateway":"epay","amount":"8.88",
                    "email":"buyer@example.com","code":site.code,"mail_state":site.mail}]))
            }
            "db.query" if sql.contains("test_invite_code") => {
                assert!(site.locked);
                assert_eq!(args["params"][0],"usd-faka/FK123");
                Ok(if site.generated { json!([{"code":"TESTCODE"}]) } else { json!([]) })
            }
            "db.query" if sql.contains("LEFT JOIN test_pay") && sql.contains("o.email = ?") => {
                assert_eq!(args["params"], json!(["FK123", "FK123", "FK123"]));
                Ok(json!([{"order_no":"FK123","method_name":"扫码支付","gateway":"epay",
                    "payment_context":"{\"epay_type\":\"alipay\"}","status":1,
                    "remaining_seconds":-100,"amount":"8.88","code":"ORIGINAL"}]))
            }
            "options.module.get" => Ok(json!("17")),
            "admin.call" => {
                assert!(site.locked && !site.generated);
                assert_eq!(args,json!({"route":"InviteCode/Generate","actor_id":17,"params":{"count":1,"note":"usd-faka/FK123"}}));
                site.generated=true;
                Ok(json!({"ok":true,"data":{"codes":["TESTCODE"]}}))
            }
            "db.execute" if sql.contains("SET code=") => {
                assert!(site.locked);
                assert_eq!(args["tx"],"txn");
                if site.fail_write { return Err("interrupted".into()); }
                site.code=Some(text(&args["params"][0]).to_owned());
                Ok(json!({"affected":1}))
            }
            "db.execute" if sql.contains("SET mail_state=") => {
                site.mail=args["params"].get(1).map(|_|text(&args["params"][0])).unwrap_or("sending").into();
                Ok(json!({"affected":1}))
            }
            "notice.mail" => {
                assert!(!site.locked);
                assert_eq!(args["to"],"buyer@example.com");
                assert!(text(&args["body"]).contains("TESTCODE"));
                site.sent+=1;
                Ok(Value::Null)
            }
            _ => panic!("unexpected host operation: {op}")
        }
    })
}

fn paid() -> Value {
    json!({"payment":{"order_no":"FK123","user_id":0,"gateway":"epay","amount":"8.88",
        "paid":true,"status":1,"trade_field":"module","biz_data":"{\"module\":\"usd-faka\"}"}})
}

#[test]
fn payment_group_uses_row_scoped_adminx_conditions() {
    let settings: Value =
        serde_json::from_str(include_str!("../frontend/settings.adminx.json")).unwrap();
    let fields = settings["fields"]
        .as_array()
        .unwrap()
        .iter()
        .find(|f| f["id"] == "usd_faka_methods")
        .unwrap()["fields"]
        .as_array()
        .unwrap();
    // AdminX prefixes each controller with the row name via dep[0].split('|').
    // A nested array stops rendering all subsequent inputs in the group.
    for field in fields {
        if let Some(dep) = field.get("dependency") {
            let controls = dep[0].as_str().unwrap().split('|');
            let count = controls.clone().count();
            assert!(controls
                .into_iter()
                .all(|id| fields.iter().any(|f| f["id"] == id)));
            assert_eq!(dep[1].as_str().unwrap().split('|').count(), count);
            assert_eq!(dep[2].as_str().unwrap().split('|').count(), count);
        }
    }
    let custom = fields.iter().find(|f| f["id"] == "epay_custom").unwrap();
    assert_eq!(
        custom["dependency"],
        json!(["gateway|epay_mode", "==|==", "epay|custom"])
    );
    let options = dispatch("settings.options", &json!({})).unwrap();
    assert_eq!(
        options["gateway"],
        json!({
            "alipay":"支付宝", "alipay_page":"支付宝跳转", "epay":"易支付"
        })
    );
}

#[test]
fn admin_search_returns_original_code_and_payment_state() {
    let input = json!({"from_admin":true,"is_admin":true,"params":{"search":"FK123"}});
    let result = dispatch("orders", &input).unwrap();
    let row = &result["rows"][0];
    assert_eq!(row["code"], "ORIGINAL");
    assert_eq!(row["phase"], "paid");
    assert_eq!(row["symbol"], "¥");
    assert!(row.get("payment_context").is_none());
    assert_eq!(result["more"], false);
}

#[test]
fn recover_code_then_handle_replays() {
    SITE.with(|s| s.borrow_mut().fail_write = true);
    assert!(dispatch("payment.fulfill", &paid()).is_err());
    SITE.with(|s| {
        assert!(s.borrow().generated && !s.borrow().locked);
        s.borrow_mut().fail_write = false;
    });
    for _ in 0..2 {
        dispatch("payment.fulfill", &paid()).unwrap();
    }
    SITE.with(|s| {
        assert_eq!(s.borrow().code.as_deref(), Some("TESTCODE"));
        assert_eq!(s.borrow().sent, 1);
    });
}

#[test]
fn reject_untrusted_or_mismatched_payment() {
    for (field, value) in [
        ("amount", json!("8.89")),
        ("paid", json!(false)),
        ("status", json!(3)),
        ("gateway", json!("alipay")),
        ("user_id", json!(5)),
        ("trade_field", json!("content")),
        ("biz_data", json!("{\"module\":\"other\"}")),
    ] {
        let mut input = paid();
        input["payment"][field] = value;
        assert!(dispatch("payment.fulfill", &input).is_err());
    }
    assert!(dispatch("payment.fulfill", &json!({"params":paid()})).is_err());
    assert!(dispatch(
        "orders",
        &json!({"is_admin":true,"params":{"from_admin":true}})
    )
    .is_err());
    assert!(dispatch("status", &json!({"params":{"order_no":"FK123"}})).is_err());
    SITE.with(|s| assert!(!s.borrow().generated));
}
