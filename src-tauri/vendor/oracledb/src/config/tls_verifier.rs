//-----------------------------------------------------------------------------
// Copyright (c) 2026, Oracle and/or its affiliates.
//
// This software is dual-licensed to you under the Universal Permissive License
// (UPL) 1.0 as shown at https://oss.oracle.com/licenses/upl and Apache License
// 2.0 as shown at http://www.apache.org/licenses/LICENSE-2.0. You may choose
// either license.
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//    https://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.
//-----------------------------------------------------------------------------

//-----------------------------------------------------------------------------
// tls_verifier.rs
//
// LiteDB: added. A server certificate check supplied by the application. The
// driver itself only knows the public certificate authorities and a wallet.
//-----------------------------------------------------------------------------

use std::sync::Arc;

use rustls::client::danger::ServerCertVerifier;

/// Decides whether to trust the certificate of a database.
#[derive(Clone, Debug)]
pub struct TlsVerifier(Arc<dyn ServerCertVerifier>);

impl TlsVerifier {
    pub fn new(verifier: Arc<dyn ServerCertVerifier>) -> Self {
        Self(verifier)
    }

    pub(crate) fn get(&self) -> Arc<dyn ServerCertVerifier> {
        self.0.clone()
    }
}

// the configuration can be compared, so everything in it has to be
impl PartialEq for TlsVerifier {
    fn eq(&self, other: &Self) -> bool {
        Arc::ptr_eq(&self.0, &other.0)
    }
}

impl Eq for TlsVerifier {}
