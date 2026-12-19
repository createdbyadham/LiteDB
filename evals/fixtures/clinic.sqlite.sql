-- A clinic group's database, the way one looks after some years: status codes
-- kept in a lookup table, money in cents and two currencies, an archive table
-- with the same columns, records merged into others, test records, shift times
-- as epoch seconds, and an import table nobody dropped. Filled by
-- evals/src/clinicData.ts; every person in it is invented.

CREATE TABLE sites (id INTEGER PRIMARY KEY, name TEXT NOT NULL, country TEXT NOT NULL, opened_on DATE NOT NULL, closed_on DATE);

CREATE TABLE departments (id INTEGER PRIMARY KEY, site_id INTEGER NOT NULL REFERENCES sites(id), name TEXT NOT NULL, cost_centre TEXT);

CREATE TABLE staff (
    id INTEGER PRIMARY KEY, first_name TEXT NOT NULL, last_name TEXT NOT NULL, email TEXT, role TEXT NOT NULL,
    dept_id INTEGER REFERENCES departments(id), manager_id INTEGER REFERENCES staff(id), hired_on DATE NOT NULL, left_on DATE, fte REAL NOT NULL
);

CREATE TABLE practitioners (prov_no TEXT PRIMARY KEY, staff_id INTEGER NOT NULL REFERENCES staff(id), speciality TEXT NOT NULL, site_id INTEGER NOT NULL REFERENCES sites(id));

CREATE TABLE patients (
    id INTEGER PRIMARY KEY, mrn TEXT NOT NULL, first_name TEXT NOT NULL, last_name TEXT NOT NULL, dob DATE, sex TEXT, email TEXT, phone TEXT,
    home_site INTEGER REFERENCES sites(id), registered_on DATE NOT NULL, merged_into INTEGER REFERENCES patients(id), is_test INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE patient_contacts (id INTEGER PRIMARY KEY, patient_id INTEGER NOT NULL REFERENCES patients(id), relation TEXT NOT NULL, full_name TEXT NOT NULL, phone TEXT);

CREATE TABLE appt_types (id INTEGER PRIMARY KEY, code TEXT NOT NULL, label TEXT NOT NULL, default_min INTEGER NOT NULL);

CREATE TABLE appointments (
    id INTEGER PRIMARY KEY, patient_id INTEGER NOT NULL REFERENCES patients(id), prov_no TEXT NOT NULL REFERENCES practitioners(prov_no),
    site_id INTEGER NOT NULL REFERENCES sites(id), type_id INTEGER NOT NULL REFERENCES appt_types(id), booked_on DATE NOT NULL, starts_at DATETIME NOT NULL,
    status_cd INTEGER NOT NULL, channel TEXT
);

CREATE TABLE appointments_archive (
    id INTEGER PRIMARY KEY, patient_id INTEGER NOT NULL, prov_no TEXT, site_id INTEGER NOT NULL, type_id INTEGER NOT NULL, booked_on DATE, starts_at DATETIME NOT NULL,
    status_cd INTEGER NOT NULL, channel TEXT
);

CREATE TABLE ref_codes (domain TEXT NOT NULL, code INTEGER NOT NULL, meaning TEXT NOT NULL, PRIMARY KEY (domain, code));

CREATE TABLE invoices (
    id INTEGER PRIMARY KEY, inv_no TEXT NOT NULL, patient_id INTEGER NOT NULL REFERENCES patients(id), appt_id INTEGER REFERENCES appointments(id),
    issued_on DATE NOT NULL, due_on DATE NOT NULL, state_cd INTEGER NOT NULL, currency TEXT NOT NULL
);

CREATE TABLE invoice_lines (id INTEGER PRIMARY KEY, invoice_id INTEGER NOT NULL REFERENCES invoices(id), descr TEXT NOT NULL, qty INTEGER NOT NULL, unit_cents INTEGER NOT NULL, discount_cents INTEGER NOT NULL DEFAULT 0);

CREATE TABLE payments (id INTEGER PRIMARY KEY, invoice_id INTEGER NOT NULL REFERENCES invoices(id), paid_on DATE NOT NULL, amount_cents INTEGER NOT NULL, method TEXT NOT NULL, refund_of INTEGER REFERENCES payments(id));

CREATE TABLE fx_rates (day DATE NOT NULL, currency TEXT NOT NULL, to_eur REAL NOT NULL, PRIMARY KEY (day, currency));

CREATE TABLE insurers (id INTEGER PRIMARY KEY, name TEXT NOT NULL, country TEXT NOT NULL);

CREATE TABLE policies (id INTEGER PRIMARY KEY, patient_id INTEGER REFERENCES patients(id), insurer_id INTEGER NOT NULL REFERENCES insurers(id), valid_from DATE NOT NULL, valid_to DATE, cover_pct INTEGER NOT NULL);

CREATE TABLE claims (id INTEGER PRIMARY KEY, invoice_id INTEGER NOT NULL REFERENCES invoices(id), policy_id INTEGER NOT NULL REFERENCES policies(id), submitted_on DATE NOT NULL, decided_on DATE, outcome_cd INTEGER, approved_cents INTEGER);

CREATE TABLE drugs (id INTEGER PRIMARY KEY, name TEXT NOT NULL, form TEXT NOT NULL);

CREATE TABLE prescriptions (id INTEGER PRIMARY KEY, appt_id INTEGER NOT NULL REFERENCES appointments(id), drug_id INTEGER NOT NULL REFERENCES drugs(id), dose_mg REAL NOT NULL, days INTEGER NOT NULL, issued_on DATE NOT NULL);

CREATE TABLE lab_orders (id INTEGER PRIMARY KEY, appt_id INTEGER NOT NULL REFERENCES appointments(id), ordered_at DATETIME NOT NULL);

CREATE TABLE lab_results (id INTEGER PRIMARY KEY, order_id INTEGER NOT NULL REFERENCES lab_orders(id), test_code TEXT NOT NULL, value REAL NOT NULL, unit TEXT NOT NULL, ref_low REAL, ref_high REAL, resulted_at DATETIME NOT NULL, void INTEGER NOT NULL DEFAULT 0);

CREATE TABLE shifts (id INTEGER PRIMARY KEY, staff_id INTEGER NOT NULL REFERENCES staff(id), site_id INTEGER NOT NULL REFERENCES sites(id), starts_epoch INTEGER NOT NULL, ends_epoch INTEGER NOT NULL);

CREATE TABLE leave_requests (id INTEGER PRIMARY KEY, staff_id INTEGER NOT NULL REFERENCES staff(id), from_date DATE NOT NULL, to_date DATE NOT NULL, kind TEXT NOT NULL, state TEXT NOT NULL);

CREATE TABLE feedback (id INTEGER PRIMARY KEY, appt_id INTEGER NOT NULL REFERENCES appointments(id), score INTEGER NOT NULL, comment TEXT, created_at DATETIME NOT NULL);

CREATE TABLE messages (id INTEGER PRIMARY KEY, patient_id INTEGER NOT NULL REFERENCES patients(id), direction TEXT NOT NULL, body TEXT NOT NULL, sent_at DATETIME NOT NULL);

CREATE TABLE rooms (id INTEGER PRIMARY KEY, site_id INTEGER NOT NULL REFERENCES sites(id), name TEXT NOT NULL, capacity INTEGER NOT NULL);

CREATE TABLE tmp_patients_import (row_no INTEGER, mrn TEXT, full_name TEXT, site TEXT, imported_on DATE);

CREATE TABLE audit_events (id INTEGER PRIMARY KEY, at DATETIME NOT NULL, actor_id INTEGER, what TEXT NOT NULL);
