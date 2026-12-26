-- phase: expand
-- Plan 167 (a private network on a domain you own): the name a person proposes for one of their paired machines
-- under a domain they proved, <label>.<domain>. A proposal is stored and nothing more: no DNS record is published,
-- no connection is made and no machine is told. Removing the domain removes the names under it.
CREATE TABLE IF NOT EXISTS mesh_names (
    id text COLLATE "C" PRIMARY KEY,
    subject text COLLATE "C" NOT NULL,
    machine_id text COLLATE "C" NOT NULL,
    domain_id text COLLATE "C" NOT NULL REFERENCES mesh_domains (id) ON DELETE CASCADE,
    label text COLLATE "C" NOT NULL,
    created_at text COLLATE "C" NOT NULL DEFAULT ov_now(),
    updated_at text COLLATE "C" NOT NULL DEFAULT ov_now()
);
-- One name for each machine, and each name under a domain names one machine.
CREATE UNIQUE INDEX IF NOT EXISTS mesh_names_machine_idx ON mesh_names (subject, machine_id);
CREATE UNIQUE INDEX IF NOT EXISTS mesh_names_label_idx ON mesh_names (domain_id, label);
