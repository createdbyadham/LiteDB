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
// interrupt.rs
//
// LiteDB: added. Stops a call that is waiting for the database, from another
// thread. The driver can break off a call by itself, but only once the call
// timeout set beforehand has passed.
//-----------------------------------------------------------------------------

use std::sync::Arc;
use std::sync::atomic::AtomicU8;
use std::sync::atomic::Ordering;
use std::time::Duration;

/// How often a call that waits for the database looks at its interrupt.
pub(crate) const POLL_INTERVAL: Duration = Duration::from_millis(200);

/// How long one write may take on a connection that is in use.
pub(crate) const WRITE_LIMIT: Duration = Duration::from_secs(60);

const SHIELDED: u8 = 0;
const ARMED: u8 = 1;
const CANCEL: u8 = 2;
const ABANDON: u8 = 3;

/// What the thread that waits for the database has been asked to do.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Request {
    Nothing,
    Cancel,
    Abandon,
}

/// A handle on a connection's calls that any thread can hold.
///
/// A cancelled call returns `ErrorKind::CallTimeoutExceeded` once the database
/// has confirmed that it stopped, and the connection can still be used.
#[derive(Clone, Debug)]
pub struct Interrupt(Arc<AtomicU8>);

impl Interrupt {
    pub(crate) fn new() -> Self {
        Self(Arc::new(AtomicU8::new(SHIELDED)))
    }

    /// Lets `cancel` stop the calls that follow, and forgets an earlier
    /// request.
    pub fn arm(&self) {
        self.set_unless_abandoned(ARMED);
    }

    /// Keeps `cancel` away from the calls that follow: a commit that is broken
    /// off leaves its outcome unknown.
    pub fn shield(&self) {
        self.set_unless_abandoned(SHIELDED);
    }

    /// Asks the database to stop the call that is running.
    pub fn cancel(&self) {
        let _ = self.0.compare_exchange(
            ARMED,
            CANCEL,
            Ordering::SeqCst,
            Ordering::SeqCst,
        );
    }

    /// Gives the connection up. A call that waits returns with an error and
    /// nothing can be sent any more.
    pub fn abandon(&self) {
        self.0.store(ABANDON, Ordering::SeqCst);
    }

    /// Returns what was asked for. A cancel is handed out once, because the
    /// break that follows it waits for the database as well.
    pub(crate) fn take(&self) -> Request {
        if self
            .0
            .compare_exchange(
                CANCEL,
                SHIELDED,
                Ordering::SeqCst,
                Ordering::SeqCst,
            )
            .is_ok()
        {
            Request::Cancel
        } else if self.0.load(Ordering::SeqCst) == ABANDON {
            Request::Abandon
        } else {
            Request::Nothing
        }
    }

    fn set_unless_abandoned(&self, value: u8) {
        let mut state = self.0.load(Ordering::SeqCst);
        while state != ABANDON {
            match self.0.compare_exchange(
                state,
                value,
                Ordering::SeqCst,
                Ordering::SeqCst,
            ) {
                Ok(_) => return,
                Err(current) => state = current,
            }
        }
    }
}
