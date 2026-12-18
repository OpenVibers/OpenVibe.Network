# Legacy URL reconciliation (one-time operator procedure)

Keep all three rollout switches **off**. This is not a boot, deploy or CI step.
With reuse off, the [resolver](username-proof.md) does not need a coverage row
for a current, continuous claim. If the enable flag is set before a verified
coverage row exists (or Network cannot read it), Network logs `Activation refused`
and keeps changes and reuse off for that process. It still serves continuous
legacy links; ambiguous or suppressed names still refuse. Attesting does not
activate a running instance: restart Network only after the separate rollout GO.
To consider enabling reuse later, a data owner
must first establish coverage back to the **first** issued name. Neither 0097's
preflight nor a clean 0101 installation proves that.

## Independent evidence

1. In an authorized isolated restore, replay the issuer's retained records from
   inception through the review cut. Account for imports, sign-ups, both sides
   of renames and recoveries, releases, merges, erasure and hard deletes. Include
   expired and vacant names. Verify provenance, sequence boundaries and gaps
   against the independent issuance/deletion records, including pre-registry
   records. Verify the mapping from historic owners to immutable user subjects.
   A dump of today's users, registry, surviving history or markers is **not**
   that record. If the historical sources are unavailable, incomplete or
   contradictory, stop. Do not reconstruct erased identities or guess.
2. Group by the exact registry spelling (PostgreSQL `lower` under `C` collation;
   no `@`). Produce **one** line per spelling, including protected/restricted
   names. A continuously linked claim (including a linked hold) with one
   proven owner gets that subject's fingerprint. A confirmed unlink, hard
   delete, unlinked reservation, ownership change or vacancy gets `deny`. A
   known denial is safe only if an existing permanent negative marker matches
   it. Never classify an unknown as a denial or infer continuity after a gap.
3. Use UTF-8 with LF endings, including the final LF. The first line is exactly
   `openvibe-legacy-links-v1`. Each subsequent line is the lowercase hex SHA-256
   of the canonical name bytes, **one tab**, then either the lowercase hex
   SHA-256 of the case-sensitive `usr_…` subject bytes or the literal `deny`.
   Do not hash a newline. For example, given the **independently reviewed**
   private rows, not the live database, the serialization is:

   ```js
   const hex = s => require('node:crypto').createHash('sha256').update(s, 'utf8').digest('hex');
   const file = 'openvibe-legacy-links-v1\n' + reviewed.map(({ canonical, subject, denied }) =>
       hex(canonical) + '\t' + (denied ? 'deny' : hex(subject)) + '\n').join('');
   ```

4. Have a second reviewer verify the file against the independent records and
   record the exact file SHA-256, target installation, source coverage and cut
   in the restricted change record. Obtain the pin from **that record**, not
   by hashing the input at invocation time. The pin detects substitution, not
   omissions from the underlying records. Keep the file private, outside Git,
   logs and tickets: deterministic hashes are guessable. Follow retention policy.

## Check, then attest

Run the deployed Network revision containing 0101 during a quiet window.
Verify the intended primary, schema and off state on every writer. Use the
operator's protected environment with `DATABASE_DIRECT_URL` (direct migration
role), explicit `NETWORK_USERNAME_ENABLED=0` and the reviewed digest in
`NETWORK_LEGACY_INVENTORY_SHA256`. No implicit `.env`, pool URL or URL argument.
Set `INVENTORY` to the private local file's path. First run only:

```sh
npm run username:legacy:attest < "$INVENTORY"
```

The default uses a repeatable-read, read-only transaction. It checks the ledger,
enabled triggers, live subjects and active registry anchors, both sides of history,
and exact two-way agreement between the inventory and all continuity markers.
Only after a passing check, independent approval and verification of the same
target and digest, the authorized operator may run:

```sh
npm run username:legacy:attest -- --apply < "$INVENTORY"
```

This repeats the read-only check, then briefly locks the identity, coverage
and ledger tables against writers, rechecks against fresh committed data, and
inserts **one** `reconciled = true` row if still absent. Reads continue. There
is a two-second lock timeout. No marker, identity or rollout setting is edited.
Rechecking identical evidence immediately afterwards reports already attested
without writing. After a lost connection, rerun the read-only check first.

**Any HOLD or unexpected result: leave reuse off.** A new claim since review
requires a fresh independent reconciliation and digest. A missing marker for
a historical name, mismatched owner or false positive needs a separately
reviewed fail-closed repair; this tool cannot repair it. Never promote a
negative marker, insert a coverage row manually, or enable reuse as a test.
A restored database or a gap in trigger coverage requires a new review before
serving reuse. Record the result privately and continue the remaining
[two-account release gate](username-proof.md); attestation alone is not GO.
