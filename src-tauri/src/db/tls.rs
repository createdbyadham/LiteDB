//! The check of an Oracle server's certificate, for the SSL modes the driver has
//! no setting for. The other engines' drivers bring their own.

use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
use rustls::client::WebPkiServerVerifier;
use rustls::crypto::CryptoProvider;
use rustls::pki_types::pem::PemObject;
use rustls::pki_types::{CertificateDer, ServerName, UnixTime};
use rustls::{CertificateError, DigitallySignedStruct, RootCertStore, SignatureScheme};
use std::sync::Arc;

fn provider() -> Arc<CryptoProvider> {
    CryptoProvider::get_default()
        .cloned()
        .unwrap_or_else(|| Arc::new(rustls::crypto::aws_lc_rs::default_provider()))
}

/// Encryption alone: any certificate will do, as with the other engines' `prefer`
/// and `require`.
#[derive(Debug)]
struct TrustAny {
    schemes: Vec<SignatureScheme>,
}

impl ServerCertVerifier for TrustAny {
    fn verify_server_cert(
        &self,
        _end_entity: &CertificateDer<'_>,
        _intermediates: &[CertificateDer<'_>],
        _server_name: &ServerName<'_>,
        _ocsp_response: &[u8],
        _now: UnixTime,
    ) -> Result<ServerCertVerified, rustls::Error> {
        Ok(ServerCertVerified::assertion())
    }

    // The signature proves that the server holds the certificate's key. With any
    // certificate accepted that proves nothing, and checking it would refuse the
    // version 1 certificates Oracle's wallet tool makes.
    fn verify_tls12_signature(
        &self,
        _message: &[u8],
        _cert: &CertificateDer<'_>,
        _dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        Ok(HandshakeSignatureValid::assertion())
    }

    fn verify_tls13_signature(
        &self,
        _message: &[u8],
        _cert: &CertificateDer<'_>,
        _dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        Ok(HandshakeSignatureValid::assertion())
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.schemes.clone()
    }
}

/// The certificate has to come from a trusted authority.
#[derive(Debug)]
struct Checked {
    inner: Arc<WebPkiServerVerifier>,
    /// The name it has to be for: the real host, also when a tunnel makes the
    /// connection go to 127.0.0.1. `None` leaves the name unchecked.
    name: Option<ServerName<'static>>,
}

impl ServerCertVerifier for Checked {
    fn verify_server_cert(
        &self,
        end_entity: &CertificateDer<'_>,
        intermediates: &[CertificateDer<'_>],
        server_name: &ServerName<'_>,
        ocsp_response: &[u8],
        now: UnixTime,
    ) -> Result<ServerCertVerified, rustls::Error> {
        let name = self.name.as_ref().unwrap_or(server_name);
        let checked =
            self.inner
                .verify_server_cert(end_entity, intermediates, name, ocsp_response, now);
        match checked {
            // The name is the last thing looked at, so all the rest was right.
            Err(rustls::Error::InvalidCertificate(
                CertificateError::NotValidForName | CertificateError::NotValidForNameContext { .. },
            )) if self.name.is_none() => Ok(ServerCertVerified::assertion()),
            other => other,
        }
    }

    fn verify_tls12_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        self.inner.verify_tls12_signature(message, cert, dss)
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        self.inner.verify_tls13_signature(message, cert, dss)
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.inner.supported_verify_schemes()
    }
}

pub fn trust_any() -> Arc<dyn ServerCertVerifier> {
    Arc::new(TrustAny {
        schemes: provider()
            .signature_verification_algorithms
            .supported_schemes(),
    })
}

/// Checks against `root_cert`, a PEM file, or the authorities the system trusts.
/// `host` is the name the certificate has to be for, `None` for any.
pub fn checked(
    root_cert: Option<&str>,
    host: Option<&str>,
) -> Result<Arc<dyn ServerCertVerifier>, String> {
    let mut roots = RootCertStore::empty();
    match root_cert {
        Some(path) => {
            let pem = std::fs::read(path)
                .map_err(|e| format!("Could not read the CA certificate {path}: {e}"))?;
            for cert in CertificateDer::pem_slice_iter(&pem) {
                let cert = cert.map_err(|e| format!("{path} is not a PEM certificate: {e}"))?;
                roots
                    .add(cert)
                    .map_err(|e| format!("The CA certificate {path} cannot be used: {e}"))?;
            }
            if roots.is_empty() {
                return Err(format!("{path} holds no PEM certificate."));
            }
        }
        None => {
            let native = rustls_native_certs::load_native_certs();
            roots.add_parsable_certificates(native.certs);
            if roots.is_empty() {
                return Err(
                    "The system has no trusted certificates to check the server against. \
                     Choose the CA certificate in the connection's settings."
                        .into(),
                );
            }
        }
    }
    let name = match host {
        Some(host) => Some(
            ServerName::try_from(host.to_string())
                .map_err(|_| format!("\"{host}\" is not a name a certificate can be for."))?,
        ),
        None => None,
    };
    let inner = WebPkiServerVerifier::builder_with_provider(Arc::new(roots), provider())
        .build()
        .map_err(|e| e.to_string())?;
    Ok(Arc::new(Checked { inner, name }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_ca_file_that_is_not_one_is_refused() {
        let missing = checked(Some("no/such/ca.pem"), None);
        assert!(missing.unwrap_err().contains("Could not read"));

        let file = std::env::temp_dir().join("litedb-not-a-ca.pem");
        std::fs::write(&file, "nothing here").unwrap();
        let empty = checked(file.to_str(), None);
        let _ = std::fs::remove_file(&file);
        assert!(empty.unwrap_err().contains("holds no PEM certificate"));
    }

    #[test]
    fn any_certificate_passes_when_only_encryption_is_asked_for() {
        let verifier = trust_any();
        let name = ServerName::try_from("db.example").unwrap();
        let cert = CertificateDer::from(vec![1, 2, 3]);
        assert!(verifier
            .verify_server_cert(&cert, &[], &name, &[], UnixTime::now())
            .is_ok());
        assert!(!verifier.supported_verify_schemes().is_empty());
    }
}
