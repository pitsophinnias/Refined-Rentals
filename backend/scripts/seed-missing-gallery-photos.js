/**
 * scripts/seed-missing-gallery-photos.js
 *
 * Restores "main" gallery rows for older photos that already exist as files
 * in backend/uploads/gallery (committed to git) but have no gallery table
 * row at all on some databases — the file is there, but nothing in the
 * gallery table points at it, so it never shows up in the Gallery Manager
 * or the homepage film reel.
 *
 * Run once locally, and once on the VPS after pulling (from the backend folder):
 *
 *   node scripts/seed-missing-gallery-photos.js
 *
 * Safe to run more than once: each photo is tagged with a marker
 * original_name ("seed-upload-<filename>"); a photo already seeded is
 * skipped, and sort_order is only rewritten when the run actually inserts
 * something new. Never modifies or deletes an existing row or file.
 */

require("dotenv").config();
const fs   = require("fs");
const path = require("path");
const { pool } = require("../db.js");

const UPLOAD_DIR = path.join(__dirname, "..", "uploads", "gallery");

// 7 unique photos (of the original 9 files) that need a "main" row restored.
// 1782950221524-pbkdltbblq.jpeg and 1782950254431-zcfg7bto29.jpeg are
// byte-identical copies of two of these (already used elsewhere, e.g. the
// "contact" category) and are intentionally excluded here.
const SEEDS = [
  { filename: "1782948994731-fmnw359j7iv.jpeg", label: "Frame Tent" },
  { filename: "1782948994780-uw7nrbgfqws.jpeg",  label: "Mobile Toilet Outside" },
  { filename: "1782948994824-xh7nd3rou09.jpeg",  label: "Mobile Toilet Outside 2" },
  { filename: "1782948994978-8gdzjgvc8tb.jpeg",  label: "Frame Tent Outside" },
  { filename: "1782948995440-fe9tqsym4ya.jpeg",  label: "Mobile Toilet Inside" },
  { filename: "1782948995681-dlxkd11t7xe.jpeg",  label: "Mobile Toilet Inside 2" },
  { filename: "1782948996072-k2upschzer.jpeg",   label: "Mobile Toilet" },
];

const CATEGORY = "main";

function markerFor(filename) {
  return `seed-upload-${filename}`;
}

// Spreads newItems evenly among existing, preserving each list's own order:
// every item gets a fractional position in [0,1) and the two lists are
// merged by that position. (Same approach as scripts/seed-gallery.js.)
function interleave(existing, newItems) {
  if (existing.length === 0) return newItems.slice();
  if (newItems.length === 0) return existing.slice();
  const E = existing.length, N = newItems.length;
  const tagged = [
    ...existing.map((item, j) => ({ item, key: (j + 0.5) / E })),
    ...newItems.map((item, i) => ({ item, key: (i + 0.5) / N })),
  ];
  tagged.sort((a, b) => a.key - b.key);
  return tagged.map(t => t.item);
}

async function main() {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    const toInsert = [];
    for (const seed of SEEDS) {
      const srcPath = path.join(UPLOAD_DIR, seed.filename);
      if (!fs.existsSync(srcPath)) {
        console.warn(`Skipping ${seed.filename}: file not found at ${srcPath}`);
        continue;
      }
      const { rows } = await client.query(
        "SELECT 1 FROM gallery WHERE original_name = $1 AND category = $2",
        [markerFor(seed.filename), CATEGORY]
      );
      if (rows.length === 0) toInsert.push(seed);
      else console.log(`[${CATEGORY}] ${seed.filename} already present, skipping`);
    }

    if (toInsert.length === 0) {
      console.log(`[${CATEGORY}] nothing new to seed`);
      await client.query("COMMIT");
      console.log("Done. Nothing to insert.");
      return;
    }

    // Existing rows, in their current order, before we add anything.
    const { rows: existingRows } = await client.query(
      "SELECT id FROM gallery WHERE category = $1 ORDER BY sort_order ASC, uploaded_at ASC",
      [CATEGORY]
    );

    const insertedIds = [];
    for (const seed of toInsert) {
      const { rows } = await client.query(
        `INSERT INTO gallery (filename, original_name, label, type, url, sort_order, category)
         VALUES ($1, $2, $3, 'image', $4, 0, $5)
         RETURNING id`,
        [seed.filename, markerFor(seed.filename), seed.label, `/uploads/gallery/${seed.filename}`, CATEGORY]
      );
      insertedIds.push(rows[0].id);
      console.log(`[${CATEGORY}] seeded ${seed.filename} as "${seed.label}" (gallery id ${rows[0].id})`);
    }

    // Spread the new rows evenly among the existing ones, then rewrite
    // sort_order for the whole category as 0..n-1.
    const finalOrder = interleave(existingRows.map(r => r.id), insertedIds);
    for (let i = 0; i < finalOrder.length; i++) {
      await client.query("UPDATE gallery SET sort_order = $1 WHERE id = $2", [i, finalOrder[i]]);
    }

    await client.query("COMMIT");
    console.log(`Done. Inserted ${insertedIds.length} photo(s).`);
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    console.error("Seeding failed:", err.message);
    process.exitCode = 1;
  } finally {
    client.release();
  }
}

main().finally(() => pool.end());
