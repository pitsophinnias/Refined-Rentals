/**
 * scripts/seed-gallery.js
 *
 * One-time restore of the old homepage film-reel and Contact grid photos as
 * normal gallery rows, so they show up in the Gallery Manager alongside
 * later uploads. These photos used to be hardcoded as base64 in
 * customer-site/src/App.jsx (DEFAULT_SLIDES) until commit c97a0f2 removed
 * that fallback; the source files live in backend/scripts/seed-assets/gallery.
 *
 * Run once locally, and once on the VPS after pulling (from the backend folder):
 *
 *   node scripts/seed-gallery.js
 *
 * Safe to run more than once: each photo is tagged with a marker
 * original_name ("seed-slide-XX.jpg"); a photo already seeded for its
 * category is skipped, and sort_order is only rewritten when the run
 * actually inserts something new.
 */

require("dotenv").config();
const fs   = require("fs");
const path = require("path");
const { pool } = require("../db.js");

const ASSETS_DIR = path.join(__dirname, "seed-assets", "gallery");
const UPLOAD_DIR = path.join(__dirname, "..", "uploads", "gallery");
fs.mkdirSync(UPLOAD_DIR, { recursive: true });

// Which of the old DEFAULT_SLIDES photos to restore, and where.
const SEEDS = [
  { category: "main",    slide: "00", label: "VIP Toilet" },
  { category: "main",    slide: "01", label: "Frame Tent" },
  { category: "main",    slide: "02", label: "Frame Tent" },
  { category: "main",    slide: "03", label: "VIP Toilet Interior" },
  { category: "main",    slide: "08", label: "VIP Toilet" },
  { category: "main",    slide: "09", label: "VIP Toilet" },
  { category: "contact", slide: "02", label: "Frame Tent" },
  { category: "contact", slide: "00", label: "VIP Toilet" },
];

function markerFor(slide) {
  return `seed-slide-${slide}.jpg`;
}

function uniqueFilename() {
  return `${Date.now()}-${Math.random().toString(36).slice(2)}.jpg`;
}

// Spreads newItems evenly among existing, preserving each list's own order:
// every item gets a fractional position in [0,1) and the two lists are
// merged by that position.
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

    const byCategory = SEEDS.reduce((acc, s) => {
      (acc[s.category] ||= []).push(s);
      return acc;
    }, {});

    let totalInserted = 0;

    for (const [category, seeds] of Object.entries(byCategory)) {
      // Which of this category's seeds are not yet in the table.
      const toInsert = [];
      for (const seed of seeds) {
        const { rows } = await client.query(
          "SELECT 1 FROM gallery WHERE original_name = $1 AND category = $2",
          [markerFor(seed.slide), category]
        );
        if (rows.length === 0) toInsert.push(seed);
        else console.log(`[${category}] seed-slide-${seed.slide}.jpg already present, skipping`);
      }

      if (toInsert.length === 0) {
        console.log(`[${category}] nothing new to seed`);
        continue;
      }

      // Existing rows, in their current order, before we add anything.
      const { rows: existingRows } = await client.query(
        "SELECT id FROM gallery WHERE category = $1 ORDER BY sort_order ASC, uploaded_at ASC",
        [category]
      );

      const insertedIds = [];
      for (const seed of toInsert) {
        const srcPath = path.join(ASSETS_DIR, `slide-${seed.slide}.jpg`);
        const filename = uniqueFilename();
        const destPath = path.join(UPLOAD_DIR, filename);
        fs.copyFileSync(srcPath, destPath);

        const { rows } = await client.query(
          `INSERT INTO gallery (filename, original_name, label, type, url, sort_order, category)
           VALUES ($1, $2, $3, 'image', $4, 0, $5)
           RETURNING id`,
          [filename, markerFor(seed.slide), seed.label, `/uploads/gallery/${filename}`, category]
        );
        insertedIds.push(rows[0].id);
        console.log(`[${category}] seeded slide-${seed.slide}.jpg as "${seed.label}" (gallery id ${rows[0].id})`);
      }
      totalInserted += insertedIds.length;

      // Spread the new rows evenly among the existing ones, then rewrite
      // sort_order for the whole category as 0..n-1.
      const finalOrder = interleave(existingRows.map(r => r.id), insertedIds);
      for (let i = 0; i < finalOrder.length; i++) {
        await client.query("UPDATE gallery SET sort_order = $1 WHERE id = $2", [i, finalOrder[i]]);
      }
    }

    await client.query("COMMIT");
    console.log(totalInserted > 0 ? `Done. Inserted ${totalInserted} photo(s).` : "Done. Nothing to insert.");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    console.error("Seeding failed:", err.message);
    process.exitCode = 1;
  } finally {
    client.release();
  }
}

main().finally(() => pool.end());
