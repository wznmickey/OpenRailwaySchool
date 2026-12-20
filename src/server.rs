use std::io::Write as _;
use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::Arc;

use axum::body::Body;
use axum::extract::{Path, Query, State};
use axum::http::{header, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post, put};
use axum::{Json, Router};
use serde::Deserialize;
use serde_json::{json, Map, Value as J};
use tokio::sync::Mutex;
use tower_http::services::ServeDir;

use crate::store::{self, Store};
use crate::{check, osm};

pub struct AppState {
    pub store: Store,
    pub cache_dir: PathBuf,
    pub read_only: bool,
    /// Serialises writes and OSM fetches.
    pub write_lock: Mutex<()>,
    pub osm_lock: Mutex<()>,
}

type St = State<Arc<AppState>>;

struct ApiError(StatusCode, String);

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        (self.0, Json(json!({ "error": self.1 }))).into_response()
    }
}

impl From<anyhow::Error> for ApiError {
    fn from(e: anyhow::Error) -> Self {
        ApiError(StatusCode::BAD_REQUEST, format!("{e:#}"))
    }
}

type ApiResult<T> = Result<T, ApiError>;

pub async fn serve(state: AppState, web_dir: PathBuf, addr: SocketAddr) -> anyhow::Result<()> {
    let state = Arc::new(state);
    let api = Router::new()
        .route("/api/info", get(info))
        .route("/api/bundle", get(bundle))
        .route("/api/check", get(check_all))
        .route("/api/raw/{*path}", get(raw))
        .route("/api/entity/{kind}/{*id}", put(put_entity).delete(delete_entity))
        .route("/api/export", post(export))
        .route("/api/osm/{region}/{layer}", get(osm_layer))
        .with_state(state.clone());
    let app = api.fallback_service(ServeDir::new(web_dir).append_index_html_on_directories(true));
    let listener = tokio::net::TcpListener::bind(addr).await?;
    eprintln!("railway: serving on http://{addr}  (data: {})", state.store.root.display());
    axum::serve(listener, app).await?;
    Ok(())
}

async fn info(State(s): St) -> Json<J> {
    Json(json!({
        "version": env!("CARGO_PKG_VERSION"),
        "read_only": s.read_only,
        "static": false,
        "modes": check::MODES,
        "statuses": check::STATUSES,
        "binding_roles": check::BINDING_ROLES,
        "layers": s.store.layers_json(),
    }))
}

async fn bundle(State(s): St) -> ApiResult<Json<J>> {
    let b = s.store.load()?;
    let diags = check::check(&b);
    let mut v = serde_json::to_value(&b).map_err(anyhow::Error::from)?;
    v["diagnostics"] = serde_json::to_value(diags).map_err(anyhow::Error::from)?;
    Ok(Json(v))
}

async fn check_all(State(s): St) -> ApiResult<Json<J>> {
    let b = s.store.load()?;
    Ok(Json(serde_json::to_value(check::check(&b)).map_err(anyhow::Error::from)?))
}

async fn raw(State(s): St, Path(path): Path<String>) -> ApiResult<Response> {
    let p = s.store.safe_path(&path)?;
    if p.extension().and_then(|e| e.to_str()) != Some("toml") {
        return Err(ApiError(StatusCode::NOT_FOUND, "only .toml files".into()));
    }
    let text = tokio::fs::read_to_string(&p)
        .await
        .map_err(|e| ApiError(StatusCode::NOT_FOUND, e.to_string()))?;
    Ok(([(header::CONTENT_TYPE, "text/plain; charset=utf-8")], text).into_response())
}

#[derive(Deserialize)]
struct WriteQuery {
    #[serde(default)]
    dry_run: bool,
}

async fn put_entity(
    State(s): St,
    Path((kind, id)): Path<(String, String)>,
    Query(q): Query<WriteQuery>,
    Json(body): Json<Map<String, J>>,
) -> ApiResult<Json<J>> {
    if s.read_only && !q.dry_run {
        return Err(ApiError(StatusCode::FORBIDDEN, "server is read-only".into()));
    }
    let kind = store::kind(&kind)?;
    let _g = s.write_lock.lock().await;
    let r = s.store.write_entity(kind, &id, &body, q.dry_run, None)?;
    Ok(Json(serde_json::to_value(r).map_err(anyhow::Error::from)?))
}

async fn delete_entity(State(s): St, Path((kind, id)): Path<(String, String)>) -> ApiResult<Json<J>> {
    if s.read_only {
        return Err(ApiError(StatusCode::FORBIDDEN, "server is read-only".into()));
    }
    let kind = store::kind(&kind)?;
    let _g = s.write_lock.lock().await;
    let path = s.store.delete_entity(kind, &id)?;
    Ok(Json(json!({ "deleted": path })))
}

#[derive(Deserialize, Default)]
struct ExportBody {
    /// Project-relative paths; empty = everything.
    #[serde(default)]
    paths: Vec<String>,
    /// Extra files generated in the browser (path → text), e.g. unsaved edits.
    #[serde(default)]
    overrides: Map<String, J>,
}

async fn export(State(s): St, body: Option<Json<ExportBody>>) -> ApiResult<Response> {
    let body = body.map(|b| b.0).unwrap_or_default();
    let paths = if body.paths.is_empty() && body.overrides.is_empty() {
        s.store.all_files(None)?
    } else {
        body.paths
    };
    let mut buf = std::io::Cursor::new(Vec::new());
    {
        let mut zip = zip::ZipWriter::new(&mut buf);
        let opts = zip::write::SimpleFileOptions::default()
            .compression_method(zip::CompressionMethod::Deflated);
        let mut done = std::collections::HashSet::new();
        for (p, text) in &body.overrides {
            // Overrides only go into the zip; just keep entry names sane.
            if std::path::Path::new(p)
                .components()
                .any(|c| !matches!(c, std::path::Component::Normal(_)))
            {
                return Err(ApiError(StatusCode::BAD_REQUEST, format!("invalid path `{p}`")));
            }
            let text = text.as_str().unwrap_or_default();
            zip.start_file(p.as_str(), opts).map_err(anyhow::Error::from)?;
            zip.write_all(text.as_bytes()).map_err(anyhow::Error::from)?;
            done.insert(p.clone());
        }
        for p in paths {
            if done.contains(&p) {
                continue;
            }
            let abs = s.store.safe_path(&p)?;
            let Ok(bytes) = std::fs::read(&abs) else { continue };
            zip.start_file(p.as_str(), opts).map_err(anyhow::Error::from)?;
            zip.write_all(&bytes).map_err(anyhow::Error::from)?;
        }
        zip.finish().map_err(anyhow::Error::from)?;
    }
    Ok((
        [
            (header::CONTENT_TYPE, "application/zip"),
            (header::CONTENT_DISPOSITION, "attachment; filename=\"railway-data.zip\""),
        ],
        Body::from(buf.into_inner()),
    )
        .into_response())
}

#[derive(Deserialize)]
struct OsmQuery {
    #[serde(default)]
    refresh: bool,
}

async fn osm_layer(
    State(s): St,
    Path((region, layer)): Path<(String, String)>,
    Query(q): Query<OsmQuery>,
) -> ApiResult<Response> {
    store::validate_id(store::kind("region")?, &region)?;
    if !osm::LAYERS.contains(&layer.as_str()) {
        return Err(ApiError(StatusCode::NOT_FOUND, format!("unknown layer {layer}")));
    }
    let path = osm::cache_path(&s.cache_dir, &region, &layer);
    if !q.refresh {
        if let Ok(bytes) = tokio::fs::read(&path).await {
            return Ok(([(header::CONTENT_TYPE, "application/json")], bytes).into_response());
        }
    }
    if s.read_only && q.refresh {
        return Err(ApiError(StatusCode::FORBIDDEN, "server is read-only".into()));
    }
    let _g = s.osm_lock.lock().await;
    // Another request may have filled the cache while we waited.
    if !q.refresh {
        if let Ok(bytes) = tokio::fs::read(&path).await {
            return Ok(([(header::CONTENT_TYPE, "application/json")], bytes).into_response());
        }
    }
    let b = s.store.load()?;
    let r = b
        .entities
        .get("region")
        .and_then(|m| m.get(&region))
        .ok_or_else(|| ApiError(StatusCode::NOT_FOUND, format!("no regions/{region}.toml")))?;
    let v = osm::fetch(&region, r, &layer, &s.cache_dir)
        .await
        .map_err(|e| ApiError(StatusCode::BAD_GATEWAY, format!("{e:#}")))?;
    Ok(Json(v).into_response())
}
