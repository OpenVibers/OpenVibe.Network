-- phase: expand
-- Plan 167 (a private network on a domain you own): the proof that a person holds a domain. Network issues a
-- one-time value, the person publishes it as a TXT record at _openvibe.<domain>, and Network checks it. A verified
-- row only records the proof: nothing publishes names, opens a connection or acts on a machine because of it.
CREATE TABLE IF NOT EXISTS mesh_domains (
    id text COLLATE "C" PRIMARY KEY,
    subject text COLLATE "C" NOT NULL,
    domain text COLLATE "C" NOT NULL,
    token text COLLATE "C" NOT NULL,
    status text COLLATE "C" NOT NULL DEFAULT 'pending',
    note text COLLATE "C",
    created_at text COLLATE "C" NOT NULL DEFAULT ov_now(),
    checked_at text COLLATE "C",
    verified_at text COLLATE "C"
);
CREATE UNIQUE INDEX IF NOT EXISTS mesh_domains_subject_domain_idx ON mesh_domains (subject, domain);
-- One account holds a verified domain at a time.
CREATE UNIQUE INDEX IF NOT EXISTS mesh_domains_verified_idx ON mesh_domains (domain) WHERE status = 'verified';
