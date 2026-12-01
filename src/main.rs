use axum::{
    Json, Router,
    body::Body,
    extract::{Path, State},
    http::{StatusCode, Uri, header},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use reqwest::Client;
use rust_embed::RustEmbed;
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    collections::HashMap, env, fs, io, net::SocketAddr, path::PathBuf, sync::Arc, time::Duration,
};
use tokio::sync::RwLock;
use uuid::Uuid;

const FEIE_BUSINESS_BASE_URL: &str = "https://business.logistic.mobi";
const FEIE_CALC_BASE_URL: &str = "https://calcquery.logistic.mobi";

#[derive(RustEmbed)]
#[folder = "frontend/dist/"]
struct FrontendAssets;

#[derive(Clone, Default)]
struct AppState {
    rules: Arc<RwLock<HashMap<String, Value>>>,
    data_dir: Option<PathBuf>,
}

impl AppState {
    fn load(mut data_dir: Option<PathBuf>) -> io::Result<Self> {
        let mut rules = HashMap::new();
        if let Some(directory) = &mut data_dir {
            fs::create_dir_all(&*directory)?;
            *directory = fs::canonicalize(&*directory)?;
            let rules_file = directory.join("rules.json");
            if rules_file.exists() {
                let bytes = fs::read(&rules_file)?;
                rules = serde_json::from_slice::<HashMap<String, Value>>(&bytes)
                    .map_err(|error| io::Error::new(io::ErrorKind::InvalidData, error))?;
                for (id, rule) in &mut rules {
                    let Some(object) = rule.as_object_mut() else {
                        return Err(io::Error::new(
                            io::ErrorKind::InvalidData,
                            format!("rule set {id:?} must be a JSON object"),
                        ));
                    };
                    object.insert("id".to_owned(), Value::String(id.clone()));
                    if object.get("version").and_then(Value::as_u64).is_none() {
                        object.insert("version".to_owned(), Value::from(1_u64));
                    }
                }
            } else {
                fs::write(&rules_file, b"{}")?;
            }
        }
        Ok(Self {
            rules: Arc::new(RwLock::new(rules)),
            data_dir,
        })
    }

    fn persist_rules(&self, rules: &HashMap<String, Value>) -> io::Result<()> {
        let Some(directory) = &self.data_dir else {
            return Ok(());
        };
        fs::create_dir_all(directory)?;
        let contents = serde_json::to_vec_pretty(rules)
            .map_err(|error| io::Error::new(io::ErrorKind::InvalidData, error))?;
        let temporary_file = directory.join("rules.json.tmp");
        fs::write(&temporary_file, contents)?;
        fs::rename(temporary_file, directory.join("rules.json"))
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct FeieQuoteRequest {
    dest_code: String,
    like_weight: f64,
}

struct FeieCredentials {
    user_code: String,
    user_pwd: String,
    branch_id: Option<i64>,
    login_type: i64,
}

impl FeieCredentials {
    fn from_env() -> Result<Self, String> {
        let user_code = required_env("FEIE_USER_CODE")?;
        let user_pwd = required_env("FEIE_USER_PWD")?;
        let branch_id = std::env::var("FEIE_BRANCH_ID")
            .ok()
            .filter(|value| !value.trim().is_empty())
            .map(|value| {
                value
                    .parse::<i64>()
                    .map_err(|_| "FEIE_BRANCH_ID must be an integer".to_owned())
            })
            .transpose()?;
        let login_type = std::env::var("FEIE_LOGIN_TYPE")
            .unwrap_or_else(|_| "1".to_owned())
            .parse::<i64>()
            .map_err(|_| "FEIE_LOGIN_TYPE must be an integer".to_owned())?;
        Ok(Self {
            user_code,
            user_pwd,
            branch_id,
            login_type,
        })
    }
}

fn required_env(name: &str) -> Result<String, String> {
    std::env::var(name)
        .ok()
        .filter(|value| !value.trim().is_empty())
        .ok_or_else(|| format!("{name} is not configured"))
}

fn parse_data_dir_args(
    args: impl IntoIterator<Item = std::ffi::OsString>,
) -> Result<Option<PathBuf>, String> {
    let mut args = args.into_iter();
    let mut data_dir = None;
    while let Some(argument) = args.next() {
        if argument == "--help" || argument == "-h" {
            println!(
                "Usage: price-calc [--data-dir <DIRECTORY>]\n\nOptions:\n  --data-dir <DIRECTORY>  Persist rule sets in this directory\n  -h, --help              Show this help"
            );
            std::process::exit(0);
        }
        if argument == "--data-dir" {
            let directory = args
                .next()
                .ok_or_else(|| "--data-dir requires a directory path".to_owned())?;
            if directory.is_empty() {
                return Err("--data-dir requires a non-empty directory path".to_owned());
            }
            if data_dir.replace(PathBuf::from(directory)).is_some() {
                return Err("--data-dir may only be specified once".to_owned());
            }
            continue;
        }
        if let Some(argument) = argument.to_str()
            && let Some(directory) = argument.strip_prefix("--data-dir=")
        {
            if directory.is_empty() {
                return Err("--data-dir requires a non-empty directory path".to_owned());
            }
            if data_dir.replace(PathBuf::from(directory)).is_some() {
                return Err("--data-dir may only be specified once".to_owned());
            }
            continue;
        }
        return Err(format!(
            "unrecognized argument: {}",
            argument.to_string_lossy()
        ));
    }
    Ok(data_dir)
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let data_dir = parse_data_dir_args(env::args_os().skip(1))
        .map_err(|error| io::Error::new(io::ErrorKind::InvalidInput, error))?;
    let state = AppState::load(data_dir.clone())?;
    if let Some(directory) = state.data_dir.as_deref() {
        println!("rule sets stored in {}", directory.display());
    }
    let app = Router::new()
        .route("/api/health", get(health))
        .route("/api/postal-codes/archive", get(geonames_postal_archive))
        .route("/api/rules", get(list_rules))
        .route(
            "/api/rules/{id}",
            get(get_rule).put(put_rule).delete(delete_rule),
        )
        .route("/api/feie/quote", post(feie_quote))
        .fallback(serve_frontend)
        .with_state(state);

    let port = std::env::var("PORT")
        .ok()
        .and_then(|value| value.parse::<u16>().ok())
        .unwrap_or(8888);
    let address = SocketAddr::from(([0, 0, 0, 0], port));
    let listener = tokio::net::TcpListener::bind(address).await?;
    println!("price-calc listening on http://{address}");
    axum::serve(listener, app).await?;
    Ok(())
}

async fn health() -> Json<serde_json::Value> {
    Json(json!({ "status": "ok" }))
}

async fn geonames_postal_archive() -> Response {
    const GEONAMES_ARCHIVE_URL: &str = "https://download.geonames.org/export/zip/allCountries.zip";
    let client = match Client::builder().timeout(Duration::from_secs(180)).build() {
        Ok(client) => client,
        Err(error) => {
            return api_error_at_stage(
                StatusCode::INTERNAL_SERVER_ERROR,
                "geonames-download",
                &format!("Unable to configure GeoNames client: {error}"),
            );
        }
    };
    let response = match client.get(GEONAMES_ARCHIVE_URL).send().await {
        Ok(response) if response.status().is_success() => response,
        Ok(response) => {
            return api_error_at_stage(
                StatusCode::BAD_GATEWAY,
                "geonames-download",
                &format!("GeoNames returned HTTP {}", response.status()),
            );
        }
        Err(error) => {
            return api_error_at_stage(
                StatusCode::BAD_GATEWAY,
                "geonames-download",
                &format!("Unable to download GeoNames postal archive: {error}"),
            );
        }
    };

    let archive = match response.bytes().await {
        Ok(bytes) => bytes,
        Err(error) => {
            return api_error_at_stage(
                StatusCode::BAD_GATEWAY,
                "geonames-download",
                &format!("Unable to read GeoNames postal archive: {error}"),
            );
        }
    };

    Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, "application/zip")
        .header(header::CONTENT_LENGTH, archive.len().to_string())
        .header(header::CACHE_CONTROL, "no-store")
        .body(Body::from(archive))
        .unwrap_or_else(|_| {
            api_error_at_stage(
                StatusCode::INTERNAL_SERVER_ERROR,
                "geonames-download",
                "Unable to return postal archive",
            )
        })
}

async fn list_rules(State(state): State<AppState>) -> Json<Value> {
    let rules = state.rules.read().await;
    Json(Value::Array(rules.values().cloned().collect()))
}

async fn get_rule(Path(id): Path<String>, State(state): State<AppState>) -> Response {
    match state.rules.read().await.get(&id).cloned() {
        Some(rule) => Json(rule).into_response(),
        None => (
            StatusCode::NOT_FOUND,
            Json(json!({ "error": "Rule set not found", "id": id })),
        )
            .into_response(),
    }
}

async fn put_rule(
    Path(id): Path<String>,
    State(state): State<AppState>,
    Json(mut rule): Json<Value>,
) -> Response {
    let Some(object) = rule.as_object_mut() else {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "Rule set must be a JSON object" })),
        )
            .into_response();
    };
    object.insert("id".to_owned(), Value::String(id.clone()));
    let name = object
        .get("name")
        .and_then(Value::as_str)
        .map(str::to_owned)
        .unwrap_or_else(|| id.clone());
    object.insert("name".to_owned(), Value::String(name));

    let mut stored_rules = state.rules.write().await;
    let next_version = next_rule_set_version(stored_rules.get(&id));
    rule.as_object_mut()
        .expect("rule was validated as an object")
        .insert("version".to_owned(), Value::from(next_version));

    let mut updated_rules = stored_rules.clone();
    updated_rules.insert(id, rule.clone());
    if let Err(error) = state.persist_rules(&updated_rules) {
        return api_error_at_stage(
            StatusCode::INTERNAL_SERVER_ERROR,
            "rules-storage",
            &format!("Unable to save rule set: {error}"),
        );
    }
    *stored_rules = updated_rules;
    (StatusCode::OK, Json(rule)).into_response()
}

async fn delete_rule(Path(id): Path<String>, State(state): State<AppState>) -> Response {
    let mut stored_rules = state.rules.write().await;
    if !stored_rules.contains_key(&id) {
        return (
            StatusCode::NOT_FOUND,
            Json(json!({ "error": "Rule set not found", "id": id })),
        )
            .into_response();
    }

    let mut updated_rules = stored_rules.clone();
    updated_rules.remove(&id);
    if let Err(error) = state.persist_rules(&updated_rules) {
        return api_error_at_stage(
            StatusCode::INTERNAL_SERVER_ERROR,
            "rules-storage",
            &format!("Unable to delete rule set: {error}"),
        );
    }
    *stored_rules = updated_rules;
    Json(json!({ "deleted": true, "id": id })).into_response()
}

fn build_feie_quote_payload(destination_code: &str, like_weight: f64) -> Value {
    json!({
        "body": {
            "destCode": destination_code,
            "goodsType": 1,
            "typeAndServices": [],
            "likeWeight": like_weight,
            // The published example sends no parcel dimensions. Keep this empty until
            // the provider documents the boxWeightSizes item schema.
            "boxWeightSizes": []
        },
        "requestKey": Uuid::new_v4().to_string()
    })
}

async fn feie_quote(Json(request): Json<FeieQuoteRequest>) -> Response {
    let destination_code = request.dest_code.trim();
    if destination_code.is_empty() || destination_code.len() > 32 {
        return api_error(
            StatusCode::BAD_REQUEST,
            "destCode must be a non-empty country code (max 32 characters)",
        );
    }
    if !request.like_weight.is_finite()
        || request.like_weight <= 0.0
        || request.like_weight > 1000.0
    {
        return api_error(
            StatusCode::BAD_REQUEST,
            "likeWeight must be greater than 0 and at most 1000 kg",
        );
    }
    let credentials = match FeieCredentials::from_env() {
        Ok(credentials) => credentials,
        Err(error) => return api_error_at_stage(StatusCode::SERVICE_UNAVAILABLE, "config", &error),
    };
    let client = match Client::builder().timeout(Duration::from_secs(30)).build() {
        Ok(client) => client,
        Err(_) => {
            return api_error_at_stage(
                StatusCode::INTERNAL_SERVER_ERROR,
                "client",
                "Unable to initialize API client",
            );
        }
    };

    let token = match feie_login(&client, &credentials).await {
        Ok(token) => token,
        Err(error) => return api_error_at_stage(StatusCode::BAD_GATEWAY, "login", &error),
    };
    let payload = build_feie_quote_payload(destination_code, request.like_weight);

    let response = match client
        .post(format!(
            "{FEIE_CALC_BASE_URL}/api/Calculate/GetClientPriceOnce"
        ))
        .bearer_auth(token)
        .json(&payload)
        .send()
        .await
    {
        Ok(response) => response,
        Err(_) => {
            return api_error_at_stage(
                StatusCode::BAD_GATEWAY,
                "quote",
                "Could not reach the Feie quote service",
            );
        }
    };
    let status = response.status();
    let response_body = match response.json::<Value>().await {
        Ok(body) => body,
        Err(_) => {
            return api_error_at_stage(
                StatusCode::BAD_GATEWAY,
                "quote",
                "Feie quote service returned an invalid JSON response",
            );
        }
    };
    if !status.is_success() {
        return upstream_error("quote", status.as_u16(), &response_body);
    }
    if response_body
        .get("code")
        .and_then(Value::as_i64)
        .is_some_and(|code| code != 200)
    {
        return upstream_error("quote", status.as_u16(), &response_body);
    }
    Json(response_body).into_response()
}

async fn feie_login(client: &Client, credentials: &FeieCredentials) -> Result<String, String> {
    let mut url = format!("{FEIE_BUSINESS_BASE_URL}/api/Client/PostLoginAsync");
    let login_body = json!({
        "userCode": credentials.user_code,
        "userPwd": credentials.user_pwd,
        "branchId": credentials.branch_id.unwrap_or(0),
        "loginType": credentials.login_type
    });
    if let Some(branch_id) = credentials.branch_id {
        url.push_str(&format!("?branchId={branch_id}"));
    }
    let response = client
        .post(url)
        .json(&login_body)
        .send()
        .await
        .map_err(|_| "Could not reach the Feie login service".to_owned())?;
    let status = response.status();
    let body = response
        .json::<Value>()
        .await
        .map_err(|_| "Feie login service returned an invalid JSON response".to_owned())?;
    if !status.is_success() {
        return Err(upstream_message(status.as_u16(), &body));
    }
    if body
        .get("code")
        .and_then(Value::as_i64)
        .is_some_and(|code| code != 200)
    {
        return Err(upstream_message(status.as_u16(), &body));
    }
    body.get("data")
        .and_then(|data| data.get("token"))
        .and_then(Value::as_str)
        .filter(|token| !token.is_empty())
        .map(str::to_owned)
        .ok_or_else(|| "Feie login response did not include a token".to_owned())
}

fn next_rule_set_version(previous: Option<&Value>) -> u64 {
    previous
        .and_then(|rule_set| rule_set.get("version"))
        .and_then(Value::as_u64)
        .unwrap_or(0)
        .saturating_add(1)
}

fn api_error(status: StatusCode, error: &str) -> Response {
    api_error_at_stage(status, "validation", error)
}

fn api_error_at_stage(status: StatusCode, stage: &str, error: &str) -> Response {
    (status, Json(json!({ "error": error, "stage": stage }))).into_response()
}

fn upstream_error(stage: &str, upstream_status: u16, body: &Value) -> Response {
    (
        StatusCode::BAD_GATEWAY,
        Json(json!({
            "error": upstream_message(upstream_status, body),
            "stage": stage,
            "upstreamStatus": upstream_status,
            "upstreamCode": body.get("code")
        })),
    )
        .into_response()
}

fn upstream_message(upstream_status: u16, body: &Value) -> String {
    let message = body
        .get("message")
        .and_then(Value::as_str)
        .filter(|message| !message.trim().is_empty())
        .unwrap_or("Feie API request failed");
    let code = body.get("code").map(Value::to_string);
    match code {
        Some(code) => format!("{message} (code {code}, HTTP {upstream_status})"),
        None => format!("{message} (HTTP {upstream_status})"),
    }
}

async fn serve_frontend(uri: Uri) -> Response {
    let requested_path = uri.path().trim_start_matches('/');
    let path = if requested_path.is_empty() {
        "index.html"
    } else {
        requested_path
    };

    if let Some(asset) = FrontendAssets::get(path) {
        let content_type = mime_guess::from_path(path).first_or_octet_stream();
        return (
            StatusCode::OK,
            [(header::CONTENT_TYPE, content_type.as_ref())],
            Body::from(asset.data.into_owned()),
        )
            .into_response();
    }

    // The frontend is a single-page app; unknown frontend routes load its entry point.
    if requested_path.starts_with("api/") {
        return (StatusCode::NOT_FOUND, "Not found").into_response();
    }
    match FrontendAssets::get("index.html") {
        Some(index) => (
            StatusCode::OK,
            [(header::CONTENT_TYPE, "text/html; charset=utf-8")],
            Body::from(index.data.into_owned()),
        )
            .into_response(),
        None => (StatusCode::NOT_FOUND, "Frontend build not found").into_response(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn data_dir_argument_accepts_separate_and_equals_forms() {
        let separate =
            parse_data_dir_args(vec!["--data-dir".into(), "./rules-data".into()]).unwrap();
        assert_eq!(separate, Some(PathBuf::from("./rules-data")));

        let equals = parse_data_dir_args(vec!["--data-dir=./rules-data".into()]).unwrap();
        assert_eq!(equals, Some(PathBuf::from("./rules-data")));
        assert!(parse_data_dir_args(vec!["--data-dir".into()]).is_err());
    }

    #[test]
    fn rules_are_loaded_and_persisted_in_data_dir() {
        let directory = env::temp_dir().join(format!("price-calc-rules-{}", Uuid::new_v4()));
        let state = AppState::load(Some(directory.clone())).unwrap();
        assert!(directory.join("rules.json").is_file());
        let rules = HashMap::from([(
            "sample-id".to_owned(),
            json!({ "id": "sample-id", "name": "Sample" }),
        )]);
        state.persist_rules(&rules).unwrap();

        let reloaded = AppState::load(Some(directory.clone())).unwrap();
        assert_eq!(
            reloaded.rules.try_read().unwrap().get("sample-id"),
            Some(&json!({ "id": "sample-id", "name": "Sample", "version": 1 }))
        );
        fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn rule_set_versions_start_at_one_and_increment() {
        assert_eq!(next_rule_set_version(None), 1);
        assert_eq!(next_rule_set_version(Some(&json!({ "version": 1 }))), 2);
        assert_eq!(next_rule_set_version(Some(&json!({ "version": 7 }))), 8);
    }

    #[test]
    fn feie_request_uses_documented_fields_and_unique_request_keys() {
        let first = build_feie_quote_payload("US", 2.5);
        let second = build_feie_quote_payload("US", 2.5);
        assert_eq!(first["body"]["destCode"], "US");
        assert_eq!(first["body"]["goodsType"], 1);
        assert_eq!(first["body"]["likeWeight"], 2.5);
        assert_eq!(first["body"]["typeAndServices"], json!([]));
        assert_eq!(first["body"]["boxWeightSizes"], json!([]));
        assert_ne!(first["requestKey"], second["requestKey"]);
    }

    #[test]
    fn frontend_request_deserializes_api_camel_case() {
        let request: FeieQuoteRequest =
            serde_json::from_value(json!({"destCode": "US", "likeWeight": 2.5})).unwrap();
        assert_eq!(request.dest_code, "US");
        assert_eq!(request.like_weight, 2.5);
    }

    #[test]
    fn upstream_message_uses_provider_message_without_returning_raw_body() {
        let body =
            json!({"code": 401, "message": "invalid credentials", "data": {"token": "secret"}});
        let message = upstream_message(401, &body);
        assert!(message.starts_with("invalid credentials (code 401, HTTP 401)"));
        assert!(!message.contains("secret"));
    }
}
