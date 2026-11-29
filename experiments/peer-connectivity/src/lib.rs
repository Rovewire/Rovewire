use anyhow::{Context, Result, ensure};
use iroh::{
    Endpoint, RelayMode, RelayUrl,
    endpoint::{Builder, presets},
};
use iroh_relay::tls::CaTlsConfig;

/// Build a relay-only endpoint, optionally trusting an operator-supplied DER root.
pub fn relay_endpoint(url: &RelayUrl) -> Result<Builder> {
    let mut builder = Endpoint::builder(presets::Minimal);
    if let Some(path) = std::env::var_os("ROVEWIRE_RELAY_CA_DER") {
        ensure!(url.scheme() == "https", "private CA requires HTTPS");
        let certificate = std::fs::read(path).context("cannot read relay CA certificate")?;
        builder = builder.ca_tls_config(CaTlsConfig::custom_roots([certificate.into()]));
    }
    Ok(builder
        .clear_ip_transports()
        .relay_mode(RelayMode::Custom(url.clone().into())))
}
