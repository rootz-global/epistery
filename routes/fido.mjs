import express from "express";
import { Config } from "../dist/utils/Config.js";

/**
 * FIDO routes — store and retrieve encrypted (PRF-wrapped) rivet private keys.
 *
 * The blob is AES-GCM ciphertext, encrypted on the client with a key derived
 * from a WebAuthn PRF output. The server holds ciphertext only; the
 * decryption key never leaves the user's device. Existence of the blob is
 * not sensitive — without the FIDO credential it cannot be decrypted.
 *
 * Endpoints:
 *   POST /fido/blob            - Store blob keyed by credential ID
 *   GET  /fido/blob/:credId    - Retrieve blob by credential ID
 *
 * Storage: under the domain config path /{domain}/fido/{credentialId}.json
 *
 * Auth model (v1): anonymous read/write. The blob is encrypted; a stored blob
 * is never replaced (409), so an anonymous write cannot overwrite the only copy
 * of a key. Storage spam is limited by validating shape and rejecting oversized
 * payloads.
 *
 * @param {Object} epistery - The EpisteryAttach instance
 * @returns {express.Router}
 */
export default function fidoRoutes(epistery) {
  const router = express.Router();

  // base64url charset, length-bounded to keep filenames sane
  const isValidCredId = (s) =>
    typeof s === "string" && s.length > 0 && s.length <= 512 && /^[A-Za-z0-9_-]+$/.test(s);

  const isHexAddress = (s) =>
    typeof s === "string" && /^0x[a-fA-F0-9]{40}$/.test(s);

  const isHexString = (s) =>
    typeof s === "string" && /^0x[a-fA-F0-9]+$/.test(s) && s.length <= 4096;

  // Body parser scoped here so we don't expand global limits
  const json = express.json({ limit: "16kb" });

  router.post("/blob", json, async (req, res) => {
    try {
      const { credentialId, rivetAddress, publicKey, ciphertext, iv, label } =
        req.body || {};

      if (!isValidCredId(credentialId)) {
        return res.status(400).json({ error: "Invalid credentialId" });
      }
      if (!isHexAddress(rivetAddress)) {
        return res.status(400).json({ error: "Invalid rivetAddress" });
      }
      if (!isHexString(publicKey)) {
        return res.status(400).json({ error: "Invalid publicKey" });
      }
      if (!isHexString(ciphertext)) {
        return res.status(400).json({ error: "Invalid ciphertext" });
      }
      if (!isHexString(iv)) {
        return res.status(400).json({ error: "Invalid iv" });
      }

      const domain = (req.epistery || epistery).domainName;
      if (!domain) {
        return res.status(500).json({ error: "Domain not set" });
      }

      const config = new Config();
      await config.setPath(`/${domain}/fido`);
      // A backup is never replaced. Writes are anonymous and this file may be the
      // only copy of an identity's key, so an existing blob for this credential
      // answers 409 unless it is the very same backup (a retried POST). Only a
      // file that is truly absent (ENOENT) is written; a failed read is a 502.
      let existing = null;
      try { existing = JSON.parse((await config.readFile(`${credentialId}.json`)).toString("utf8")); }
      catch (e) { if (e?.code !== "ENOENT") return res.status(502).json({ error: `could not check for an existing backup: ${e.message}` }); }
      if (existing) {
        if (existing.rivetAddress === rivetAddress && existing.ciphertext === ciphertext && existing.iv === iv) {
          return res.json({ stored: true, credentialId, rivetAddress, already: true });
        }
        return res.status(409).json({ error: "a different backup is already stored for this passkey; it is never replaced" });
      }
      await config.writeFile(
        `${credentialId}.json`,
        JSON.stringify({
          credentialId,
          rivetAddress,
          publicKey,
          ciphertext,
          iv,
          label: typeof label === "string" ? label.slice(0, 128) : undefined,
          createdAt: new Date().toISOString(),
        }),
      );

      res.json({ stored: true, credentialId, rivetAddress });
    } catch (error) {
      console.error("[fido] Blob store error:", error);
      res.status(500).json({ error: error.message });
    }
  });

  router.get("/blob/:credentialId", async (req, res) => {
    try {
      const { credentialId } = req.params;
      if (!isValidCredId(credentialId)) {
        return res.status(400).json({ error: "Invalid credentialId" });
      }

      const domain = (req.epistery || epistery).domainName;
      if (!domain) {
        return res.status(500).json({ error: "Domain not set" });
      }

      const config = new Config();
      await config.setPath(`/${domain}/fido`);

      // 404 only when the file is truly absent: the client mints a fresh rivet on
      // "none", so a read that failed for any other reason must not say none.
      let buf;
      try {
        buf = await config.readFile(`${credentialId}.json`);
      } catch (e) {
        if (e?.code === "ENOENT") return res.status(404).json({ error: "Blob not found" });
        return res.status(502).json({ error: `could not read the backup: ${e.message}` });
      }

      const blob = JSON.parse(buf.toString("utf8"));
      res.json(blob);
    } catch (error) {
      console.error("[fido] Blob retrieve error:", error);
      res.status(500).json({ error: error.message });
    }
  });

  return router;
}