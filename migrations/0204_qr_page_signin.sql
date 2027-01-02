-- phase: expand
-- Sign in with your phone (owner, 2027-01-01; server/auth/qr-page-signin.js): the sign-in page shows a QR code and a
-- two-digit number, a phone where the person is signed in picks the number and says yes, and the browser that made
-- the request gets an ordinary Network session.
--
-- A row belongs to no one until a phone approves it (user_id). The secret, the browser's cookie nonce and the number
-- are stored only as SHA-256; `choices` is the three numbers the phone offers, fixed at creation so that opening the
-- link twice never shows which of them stays the same. expires_at is an ISO-8601 UTC string (lexical comparisons on
-- PostgreSQL and PGlite). Rows are swept two minutes after they run out, with the transfers (qr-signin.js sweep).
CREATE TABLE qr_page_requests (
    id text COLLATE "C" PRIMARY KEY,
    secret_hash text COLLATE "C" NOT NULL,
    browser_nonce_hash text COLLATE "C" NOT NULL UNIQUE,
    code_hash text COLLATE "C" NOT NULL,
    choices text COLLATE "C" NOT NULL,
    device_summary text COLLATE "C" NOT NULL,
    status text COLLATE "C" NOT NULL DEFAULT 'waiting'
        CHECK (status IN ('waiting', 'approved', 'denied', 'used')),
    user_id bigint REFERENCES users(id) ON DELETE CASCADE,
    approver_auth_time integer,
    expires_at text COLLATE "C" NOT NULL,
    created_at text COLLATE "C" NOT NULL DEFAULT ov_now()
);
CREATE INDEX qr_page_requests_expiry ON qr_page_requests (expires_at);
