import type { SQL } from "bun";

/**
 * Account size and physical usage differ. A held notebook, an unclaimed
 * upload and a retained pre-cutover representation still consume disk.
 * Track the actual stored rows transactionally, including deletes by FK.
 * Independent owners normally update different counters. Capacity checks
 * read a fixed 256 rows regardless of account or notebook count.
 */
export async function initializeStorageUsage(tx: SQL) {
  await tx.unsafe(`
    CREATE TABLE storage_buckets(
      bucket integer PRIMARY KEY CHECK(bucket BETWEEN 0 AND 255),
      bytes bigint NOT NULL DEFAULT 0 CHECK(bytes>=0)
    ) WITH (fillfactor=70);
    INSERT INTO storage_buckets(bucket) SELECT generate_series(0,255);

    CREATE FUNCTION change_storage(owner_id text, delta bigint) RETURNS void LANGUAGE plpgsql AS $$
    BEGIN
      IF delta<>0 THEN
        UPDATE storage_buckets SET bytes=bytes+delta
          WHERE bucket=(hashtextextended(owner_id,1877) & 255)::int;
        IF NOT FOUND THEN RAISE EXCEPTION 'Missing physical usage counter'; END IF;
      END IF;
    END; $$;

    CREATE FUNCTION track_payload() RETURNS trigger LANGUAGE plpgsql AS $$
    DECLARE owner_id text := coalesce(NEW.user_id,OLD.user_id);
            delta bigint;
    BEGIN
      IF TG_TABLE_NAME='pack_streams' THEN
        delta := coalesce(NEW.bytes,0)-coalesce(OLD.bytes,0);
      ELSE
        delta := coalesce(octet_length(NEW.bytes)+512,0)-coalesce(octet_length(OLD.bytes)+512,0);
        IF TG_TABLE_NAME='encrypted_covers' AND delta<>0 THEN
          UPDATE accounts SET cover_bytes=cover_bytes+delta WHERE user_id=owner_id;
        END IF;
      END IF;
      PERFORM change_storage(owner_id,delta);
      RETURN NULL;
    END; $$;
    CREATE TRIGGER track_payload AFTER INSERT OR DELETE OR UPDATE OF bytes ON pack_streams
      FOR EACH ROW EXECUTE FUNCTION track_payload();
    CREATE TRIGGER track_payload AFTER INSERT OR DELETE OR UPDATE OF bytes ON encrypted_covers
      FOR EACH ROW EXECUTE FUNCTION track_payload();
    CREATE TRIGGER track_payload AFTER INSERT OR DELETE OR UPDATE OF bytes ON legacy_ciphertext
      FOR EACH ROW EXECUTE FUNCTION track_payload();

    -- Publishing one save can promote thousands of objects. Group changes
    -- before updating the counter. Pinned bytes are counted in pack_streams.
    CREATE FUNCTION track_staging() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF TG_OP <> 'INSERT' THEN
        PERFORM change_storage(user_id,-sum(octet_length(bytes)+64))
          FROM prior_objects WHERE expires_at IS NOT NULL GROUP BY user_id ORDER BY user_id;
      END IF;
      IF TG_OP <> 'DELETE' THEN
        PERFORM change_storage(user_id,sum(octet_length(bytes)+64))
          FROM next_objects WHERE expires_at IS NOT NULL GROUP BY user_id ORDER BY user_id;
      END IF;
      RETURN NULL;
    END; $$;
    CREATE TRIGGER track_staging_insert AFTER INSERT ON pack_objects
      REFERENCING NEW TABLE AS next_objects FOR EACH STATEMENT EXECUTE FUNCTION track_staging();
    CREATE TRIGGER track_staging_delete AFTER DELETE ON pack_objects
      REFERENCING OLD TABLE AS prior_objects FOR EACH STATEMENT EXECUTE FUNCTION track_staging();
    CREATE TRIGGER track_staging_update AFTER UPDATE ON pack_objects
      REFERENCING OLD TABLE AS prior_objects NEW TABLE AS next_objects FOR EACH STATEMENT EXECUTE FUNCTION track_staging();
  `).simple();
}

/** A slow, independent recomputation belongs on the restored copy only. */
export async function verifyStorageUsage(tx: SQL) {
  const [check] = await tx`WITH stored AS (
    SELECT user_id,bytes FROM pack_streams
    UNION ALL SELECT user_id,octet_length(bytes)+64 FROM pack_objects WHERE expires_at IS NOT NULL
    UNION ALL SELECT user_id,octet_length(bytes)+512 FROM encrypted_covers
    UNION ALL SELECT user_id,octet_length(bytes)+512 FROM legacy_ciphertext
  ), expected AS (
    SELECT (hashtextextended(user_id,1877) & 255)::int bucket, sum(bytes) n FROM stored GROUP BY 1
  )
  SELECT count(*)=256 AND bool_and(b.bytes=coalesce(e.n,0)) AND NOT EXISTS (
    SELECT 1 FROM accounts a LEFT JOIN (
      SELECT user_id,sum(octet_length(bytes)+512) n FROM encrypted_covers GROUP BY user_id
    ) c USING(user_id) WHERE a.cover_bytes<>coalesce(c.n,0)
  ) AS ok FROM storage_buckets b LEFT JOIN expected e USING(bucket)`;
  if (!check.ok) throw Error("Restored physical usage counters disagree with stored data");
}
