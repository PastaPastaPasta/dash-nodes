//! The quantum page (`/quantum`): every address holding more than `MIN_BALANCE`, one row per address, and
//! whether its public key is on chain, by quantum.rs's rules as they apply to any address:
//! - `spent`: it has spent an output (Hyphen's `totalSent`).
//! - `p2pk`: it holds an output that pays its bare public key (from its UTXO list, asked only while it has
//!   never spent, and again when its transaction count changes).
//! - `registration`: a ProRegTx named an output at it as collateral, so it carries the key's signature.
//! - `key_reuse`: it is a masternode's owner or voting key, now or before a change `mn_changes` recorded.
//!
//! The list comes from Hyphen's balances snapshot, read again every `REFRESH`; on chain data only, with no
//! clustering or labels beyond the masternodes whose collateral an address holds.

use std::collections::HashMap;

use anyhow::{Result, anyhow, bail};
use rusqlite::{Connection, params};
use serde_json::{Value, json};

use crate::db::{self, get_meta, query_all, set_meta};
use crate::quantum::{self, Exposure, Hyphen, Seen};
use crate::state::NetCtx;

/// 100 DASH: the page lists addresses holding more.
pub const MIN_BALANCE: i64 = 100 * 100_000_000;
const REFRESH: i64 = 6 * 3600;
/// Balance pages of 100: enough for every address over the threshold, with room to grow.
const MAX_PAGES: usize = 1_000;
/// UTXO pages of 100 per address; an address with more counts as unknown.
const MAX_UTXO_PAGES: usize = 100;
const SCRIPTS_PER_ROUND: usize = 300;

/// One round: refresh the snapshot when it's due, then check some never-spent addresses' outputs.
pub async fn round(ctx: &NetCtx, client: &reqwest::Client) -> Result<()> {
    let fetched: i64 =
        ctx.db.read(|c| Ok(get_meta(c, "rich_fetched")?.and_then(|v| v.parse().ok()).unwrap_or(0))).await?;
    if db::now() - fetched >= REFRESH {
        refresh(ctx, client).await?;
    }
    check_scripts(ctx, client).await
}

#[derive(Debug, PartialEq)]
struct Holder {
    address: String,
    balance: i64,
    total_sent: i64,
    tx_count: i64,
}

fn num(v: &Value) -> Option<i64> {
    match v {
        Value::Number(n) => n.as_i64(),
        Value::String(s) => s.parse().ok(),
        _ => None,
    }
}

/// One page of Hyphen's `/balances`: the rows over the threshold, and whether to read on (and from where).
fn parse_page(v: &Value) -> Result<(Vec<Holder>, Option<String>)> {
    let rows = v["value"].as_array().ok_or_else(|| anyhow!("no value"))?;
    let mut out = Vec::new();
    let mut more = !rows.is_empty();
    for r in rows {
        let holder = Holder {
            address: r["address"].as_str().ok_or_else(|| anyhow!("row without address"))?.to_owned(),
            balance: num(&r["balance"]).ok_or_else(|| anyhow!("row without balance"))?,
            total_sent: num(&r["totalSent"]).ok_or_else(|| anyhow!("row without totalSent"))?,
            tx_count: num(&r["txCount"]).unwrap_or(0),
        };
        if holder.balance > MIN_BALANCE {
            out.push(holder);
        } else {
            more = false;
        }
    }
    let cursor = v["nextCursor"].as_str().filter(|_| more).map(str::to_owned);
    Ok((out, cursor))
}

/// Reads the whole list again and replaces the stored one; a failed read keeps the old list.
async fn refresh(ctx: &NetCtx, client: &reqwest::Client) -> Result<()> {
    let mut hyphen = Hyphen::new(ctx, client);
    let mut holders = Vec::new();
    let mut cursor: Option<String> = None;
    let mut height = None;
    for _ in 0..MAX_PAGES {
        let path = match &cursor {
            Some(c) => format!("/balances?limit=100&cursor={c}"),
            None => "/balances?limit=100".to_owned(),
        };
        let Some(v) = hyphen.get(&path).await? else { bail!("no answer for {path}") };
        height = height.or(v["asOfHeight"].as_i64());
        let (rows, next) = parse_page(&v)?;
        holders.extend(rows);
        match next {
            Some(c) => cursor = Some(c),
            None => break,
        }
    }
    let n = holders.len();
    ctx.db
        .write(move |c| {
            let tx = c.transaction()?;
            tx.execute("DELETE FROM rich_addresses", [])?;
            {
                let mut ins = tx.prepare_cached(
                    "INSERT OR REPLACE INTO rich_addresses (address, balance, total_sent, tx_count) VALUES (?1, ?2, ?3, ?4)",
                )?;
                for h in &holders {
                    ins.execute(params![h.address, h.balance, h.total_sent, h.tx_count])?;
                }
            }
            set_meta(&tx, "rich_fetched", &db::now().to_string())?;
            if let Some(h) = height {
                set_meta(&tx, "rich_height", &h.to_string())?;
            }
            tx.commit()?;
            Ok(())
        })
        .await?;
    tracing::info!(net = ctx.net.name(), "large addresses: {n} over {} DASH", MIN_BALANCE / 100_000_000);
    Ok(())
}

/// Whether a scriptPubKey (hex) pays a bare public key: `<33 or 65 bytes> OP_CHECKSIG`.
fn is_p2pk(hex: &str) -> bool {
    let h = hex.to_ascii_lowercase();
    (h.len() == 70 && h.starts_with("21") || h.len() == 134 && h.starts_with("41")) && h.ends_with("ac")
}

/// Never-spent addresses whose outputs haven't been looked at since their last transaction, and that
/// nothing else exposes.
async fn check_scripts(ctx: &NetCtx, client: &reqwest::Client) -> Result<()> {
    let due: Vec<(String, i64)> = ctx
        .db
        .read(|c| {
            let loaded = quantum::load(c)?;
            let seen = Seen::of(&loaded.rows, &loaded.past_keys);
            let rows: Vec<(String, i64)> = query_all(
                c,
                "SELECT r.address, r.tx_count FROM rich_addresses r LEFT JOIN address_scripts s ON s.address = r.address
                 WHERE r.total_sent = 0 AND (s.tx_count IS NULL OR s.tx_count != r.tx_count)
                 ORDER BY r.balance DESC",
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )?;
            Ok(rows
                .into_iter()
                .filter(|(a, _)| !seen.signed.contains(a.as_str()) && !seen.roles.contains(a.as_str()))
                .take(SCRIPTS_PER_ROUND)
                .collect())
        })
        .await?;
    let mut hyphen = Hyphen::new(ctx, client);
    'addresses: for (address, tx_count) in due {
        let mut cursor: Option<String> = None;
        let mut p2pk = false;
        for _ in 0..MAX_UTXO_PAGES {
            let path = match &cursor {
                Some(c) => format!("/address/{address}/utxos?limit=100&cursor={c}"),
                None => format!("/address/{address}/utxos?limit=100"),
            };
            let Some(v) = hyphen.get(&path).await? else { continue 'addresses };
            let Some(utxos) = v["value"].as_array() else { continue 'addresses };
            p2pk |= utxos.iter().any(|u| u["scriptPubKey"].as_str().is_some_and(is_p2pk));
            cursor = v["nextCursor"].as_str().map(str::to_owned);
            if p2pk || cursor.is_none() {
                break;
            }
        }
        if cursor.is_some() && !p2pk {
            continue;
        }
        ctx.db
            .write(move |c| {
                c.execute(
                    "INSERT OR REPLACE INTO address_scripts (address, tx_count, p2pk, checked) VALUES (?1, ?2, ?3, ?4)",
                    params![address, tx_count, p2pk, db::now()],
                )?;
                Ok(())
            })
            .await?;
    }
    Ok(())
}

#[derive(Default)]
struct Bucket {
    addresses: i64,
    balance: i64,
}

impl Bucket {
    fn add(&mut self, balance: i64) {
        self.addresses += 1;
        self.balance += balance;
    }

    fn json(&self) -> Value {
        json!({"addresses": self.addresses, "balance": self.balance})
    }
}

/// The page's document: totals, counts per kind of exposure, the masternode collateral summary and every row.
pub fn document(c: &Connection) -> Result<Value> {
    let loaded = quantum::load(c)?;
    let seen = Seen::of(&loaded.rows, &loaded.past_keys);
    let mut masternodes: HashMap<&str, Vec<Value>> = HashMap::new();
    for r in loaded.rows.iter().filter(|r| !r.removed) {
        if let Some(a) = r.address.as_deref() {
            masternodes
                .entry(a)
                .or_default()
                .push(json!({"protx": r.protx, "type": if r.evo { "Evo" } else { "Regular" }}));
        }
    }
    let scripts: HashMap<String, (i64, bool)> =
        query_all(c, "SELECT address, tx_count, p2pk FROM address_scripts", [], |r| {
            Ok((r.get(0)?, (r.get(1)?, r.get(2)?)))
        })?;
    let holders: Vec<Holder> = query_all(
        c,
        "SELECT address, balance, total_sent, tx_count FROM rich_addresses ORDER BY balance DESC, address",
        [],
        |r| Ok(Holder { address: r.get(0)?, balance: r.get(1)?, total_sent: r.get(2)?, tx_count: r.get(3)? }),
    )?;
    let (mut all, mut safe, mut exposed, mut unknown) =
        (Bucket::default(), Bucket::default(), Bucket::default(), Bucket::default());
    let mut by: HashMap<&str, i64> = HashMap::new();
    let rows: Vec<Value> = holders
        .iter()
        .map(|h| {
            let a = h.address.as_str();
            let script = scripts.get(a).copied();
            let mut why = Vec::new();
            if h.total_sent > 0 {
                why.push(Exposure::Spent);
            }
            if script.is_some_and(|(_, p2pk)| p2pk) {
                why.push(Exposure::P2pk);
            }
            if seen.signed.contains(a) {
                why.push(Exposure::Registration);
            }
            if seen.roles.contains(a) {
                why.push(Exposure::KeyReuse);
            }
            let verdict = if !why.is_empty() {
                Some(false)
            } else if script.is_some_and(|(n, _)| n == h.tx_count) {
                Some(true)
            } else {
                None
            };
            all.add(h.balance);
            match verdict {
                Some(true) => safe.add(h.balance),
                Some(false) => exposed.add(h.balance),
                None => unknown.add(h.balance),
            }
            for e in &why {
                *by.entry(e.name()).or_default() += 1;
            }
            let mut row = json!({
                "address": a, "balance": h.balance, "safe": verdict,
                "exposed_by": why.iter().map(|e| e.name()).collect::<Vec<_>>(),
            });
            if let Some(m) = masternodes.get(a) {
                row["masternodes"] = json!(m);
            }
            row
        })
        .collect();
    let meta = |k: &str| -> Result<Option<i64>> { Ok(get_meta(c, k)?.and_then(|v| v.parse().ok())) };
    Ok(json!({
        "min_balance": MIN_BALANCE,
        "height": meta("rich_height")?,
        "fetched": meta("rich_fetched")?,
        "totals": {"all": all.json(), "safe": safe.json(), "exposed": exposed.json(), "unknown": unknown.json()},
        "exposed_by": {
            "spent": by.get("spent").copied().unwrap_or(0),
            "p2pk": by.get("p2pk").copied().unwrap_or(0),
            "registration": by.get("registration").copied().unwrap_or(0),
            "key_reuse": by.get("key_reuse").copied().unwrap_or(0),
        },
        "masternodes": quantum::summary(c)?,
        "addresses": rows,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_a_balances_page_up_to_the_threshold() {
        let v = json!({"asOfHeight": 5, "nextCursor": "c1", "value": [
            {"address": "Xa", "balance": 20_000_000_000i64, "totalSent": 0, "txCount": 2},
            {"address": "Xb", "balance": "10000000001", "totalSent": "7", "txCount": 9},
        ]});
        let (rows, next) = parse_page(&v).unwrap();
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[1], Holder { address: "Xb".into(), balance: 10_000_000_001, total_sent: 7, tx_count: 9 });
        assert_eq!(next.as_deref(), Some("c1"));
        let v = json!({"nextCursor": "c2", "value": [
            {"address": "Xc", "balance": 10_000_000_001i64, "totalSent": 0, "txCount": 1},
            {"address": "Xd", "balance": MIN_BALANCE, "totalSent": 0, "txCount": 1},
        ]});
        let (rows, next) = parse_page(&v).unwrap();
        assert_eq!(rows.iter().map(|h| h.address.as_str()).collect::<Vec<_>>(), ["Xc"]);
        assert_eq!(next, None);
        assert!(parse_page(&json!({"value": [{"address": "Xe"}]})).is_err());
    }

    #[test]
    fn knows_a_bare_public_key_script() {
        assert!(is_p2pk(&format!("21{}ac", "02".repeat(33))));
        assert!(is_p2pk(&format!("41{}AC", "04".repeat(65))));
        assert!(!is_p2pk(&format!("76a914{}88ac", "00".repeat(20))));
        assert!(!is_p2pk(&format!("a914{}87", "00".repeat(20))));
    }

    #[test]
    fn rates_every_address_by_the_rules_that_apply_to_it() {
        let c = db::open_memory();
        for (protx, coll, addr, owner) in [("aa01", "ffff-1", "Xsigned", "Xowner"), ("bb02", "bb02-0", "Xmn", "Xo2")] {
            c.execute(
                "INSERT INTO masternodes (protx, type, collateral, collateral_address, collateral_type, owner_address,
                    registered_height, first_seen, updated) VALUES (?1, 'Regular', ?2, ?3, 'pubkeyhash', ?4, 1, 0, 0)",
                params![protx, coll, addr, owner],
            )
            .unwrap();
        }
        let b = 20_000_000_000i64;
        for (a, sent, txs) in [
            ("Xspent", 5, 3),
            ("Xsigned", 0, 1),
            ("Xowner", 0, 1),
            ("Xp2pk", 0, 1),
            ("Xsafe", 0, 2),
            ("Xstale", 0, 3),
            ("Xnew", 0, 1),
            ("Xmn", 0, 1),
        ] {
            c.execute("INSERT INTO rich_addresses VALUES (?1, ?2, ?3, ?4)", params![a, b, sent, txs]).unwrap();
        }
        for (a, txs, p2pk) in [("Xp2pk", 1, true), ("Xsafe", 2, false), ("Xstale", 2, false), ("Xmn", 1, false)] {
            c.execute("INSERT INTO address_scripts VALUES (?1, ?2, ?3, 0)", params![a, txs, p2pk]).unwrap();
        }
        set_meta(&c, "rich_height", "77").unwrap();
        let d = document(&c).unwrap();
        let row = |a: &str| d["addresses"].as_array().unwrap().iter().find(|r| r["address"] == a).unwrap().clone();
        assert_eq!(row("Xspent")["exposed_by"], json!(["spent"]));
        assert_eq!(row("Xsigned")["exposed_by"], json!(["registration"]));
        assert_eq!(row("Xowner")["exposed_by"], json!(["key_reuse"]));
        assert_eq!(row("Xp2pk")["exposed_by"], json!(["p2pk"]));
        assert_eq!(row("Xsafe")["safe"], json!(true));
        assert_eq!(row("Xstale")["safe"], json!(null));
        assert_eq!(row("Xnew")["safe"], json!(null));
        assert_eq!(row("Xmn")["safe"], json!(true));
        assert_eq!(row("Xmn")["masternodes"], json!([{"protx": "bb02", "type": "Regular"}]));
        assert_eq!(d["totals"]["all"], json!({"addresses": 8, "balance": 8 * b}));
        assert_eq!(d["totals"]["exposed"]["addresses"], 4);
        assert_eq!(d["totals"]["safe"]["addresses"], 2);
        assert_eq!(d["totals"]["unknown"]["addresses"], 2);
        assert_eq!(d["exposed_by"], json!({"spent": 1, "p2pk": 1, "registration": 1, "key_reuse": 1}));
        assert_eq!(d["height"], 77);
        assert_eq!(d["masternodes"]["masternodes"], 2);
    }
}
