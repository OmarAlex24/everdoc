use wasm_bindgen::prelude::*;

/// Whether a todo title is acceptable.
#[wasm_bindgen(js_name = validateTitle)]
pub fn validate_title(title: &str) -> bool {
    !title.trim().is_empty() && title.len() < 200
}

/// Version of the rules.
#[wasm_bindgen(js_name = rulesVersion)]
pub fn rules_version() -> String {
    acme_proto::API_PREFIX.to_string()
}
