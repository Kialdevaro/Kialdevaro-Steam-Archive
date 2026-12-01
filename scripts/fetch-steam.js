const fs = require("fs");
const path = require("path");

const ROOT_DIR = path.join(__dirname, "..");
const INDEX_PATH = path.join(ROOT_DIR, "index.json");
const LEGACY_DATA_PATH = path.join(ROOT_DIR, "games.json");
const STATE_PATH = path.join(__dirname, "steam-state.json");

const SHARD_SIZE = 1000;
const DETAIL_BATCH_SIZE = 30;
const COUNTRY_CODE = "id";
const LANGUAGE = "english";

function stripHtmlAndClean(html = "") {
  if (!html) return "";
  return String(html)
    .replace(/<br\s*\/?>/gi, " ")
    .replace(/<\/p>/gi, " ")
    .replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/\s+/g, " ")
    .trim();
}

function readJsonSafe(filePath, fallback) {
  if (!fs.existsSync(filePath)) return fallback;
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return fallback;
  }
}

function loadExistingGames() {
  const collected = [];

  const indexData = readJsonSafe(INDEX_PATH, null);
  if (indexData && Array.isArray(indexData.shards)) {
    for (const shardFile of indexData.shards) {
      const list = readJsonSafe(path.join(ROOT_DIR, shardFile), []);
      if (Array.isArray(list)) collected.push(...list);
    }
  }

  for (const fname of fs.readdirSync(ROOT_DIR)) {
    if (/^games-\d+\.json$/.test(fname)) {
      const list = readJsonSafe(path.join(ROOT_DIR, fname), []);
      if (Array.isArray(list)) collected.push(...list);
    }
  }

  const legacyList = readJsonSafe(LEGACY_DATA_PATH, []);
  if (Array.isArray(legacyList)) collected.push(...legacyList);

  return collected;
}

function writeShards(allGames) {
  const shardNames = [];
  const totalShards = Math.max(1, Math.ceil(allGames.length / SHARD_SIZE));

  for (let i = 0; i < totalShards; i++) {
    const start = i * SHARD_SIZE;
    const chunk = allGames.slice(start, start + SHARD_SIZE);
    const shardName = `games-${i + 1}.json`;
    fs.writeFileSync(
      path.join(ROOT_DIR, shardName),
      JSON.stringify(chunk, null, 2) + "\n",
      "utf8"
    );
    shardNames.push(shardName);
  }

  for (const fname of fs.readdirSync(ROOT_DIR)) {
    if (/^games-\d+\.json$/.test(fname) && !shardNames.includes(fname)) {
      fs.unlinkSync(path.join(ROOT_DIR, fname));
    }
  }

  const indexPayload = {
    total_games: allGames.length,
    shard_size: SHARD_SIZE,
    shards: shardNames,
    updated_at: new Date().toISOString()
  };

  fs.writeFileSync(INDEX_PATH, JSON.stringify(indexPayload, null, 2) + "\n", "utf8");
  return shardNames;
}

async function fetchJsonSafe(url) {
  try {
    const res = await fetch(url, {
      headers: {
        "User-Agent": "Mozilla/5.0 (compatible; KialdevaroArchiveBot/1.0)"
      }
    });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

async function discoverSteamAppIds() {
  const appMap = new Map();

  // 1. Ambil daftar game dari Steam Featured Categories (Top Sellers, Specials, New Releases, Coming Soon)
  const featured = await fetchJsonSafe(
    `https://store.steampowered.com/api/featuredcategories/?cc=${COUNTRY_CODE}&l=${LANGUAGE}`
  );
  if (featured && typeof featured === "object") {
    for (const section of Object.values(featured)) {
      if (section && Array.isArray(section.items)) {
        for (const item of section.items) {
          if (item && item.id && item.name) {
            appMap.set(String(item.id), {
              id: Number(item.id),
              title: item.name,
              thumbnail: item.large_capsule_image || item.header_image || item.small_capsule_image || "",
              is_free: Boolean(item.final_price === 0),
              price_text: item.final_price === 0
                ? "Free to Play"
                : (typeof item.final_price === "number" ? `Rp ${(item.final_price / 100).toLocaleString("id-ID")}` : "")
            });
          }
        }
      }
    }
  }

  // 2. Ambil daftar game dari Steam Featured
  const featuredMain = await fetchJsonSafe(
    `https://store.steampowered.com/api/featured/?cc=${COUNTRY_CODE}&l=${LANGUAGE}`
  );
  if (featuredMain && typeof featuredMain === "object") {
    for (const key of ["featured_win", "featured_mac", "featured_linux"]) {
      if (Array.isArray(featuredMain[key])) {
        for (const item of featuredMain[key]) {
          if (item && item.id && item.name && !appMap.has(String(item.id))) {
            appMap.set(String(item.id), {
              id: Number(item.id),
              title: item.name,
              thumbnail: item.large_capsule_image || item.header_image || "",
              is_free: Boolean(item.final_price === 0),
              price_text: item.final_price === 0
                ? "Free to Play"
                : (typeof item.final_price === "number" ? `Rp ${(item.final_price / 100).toLocaleString("id-ID")}` : "")
            });
          }
        }
      }
    }
  }

  // 3. Ambil halaman hasil pencarian Steam Store (populer & rilisan baru) untuk memperkaya katalog
  for (const filter of ["topsellers", "popularnew", ""]) {
    for (let page = 1; page <= 2; page++) {
      const searchUrl = `https://store.steampowered.com/search/results/?query=&start=${(page - 1) * 50}&count=50&category1=998&filter=${filter}&cc=${COUNTRY_CODE}&l=${LANGUAGE}&json=1`;
      const data = await fetchJsonSafe(searchUrl);
      if (data && Array.isArray(data.items)) {
        for (const item of data.items) {
          const match = String(item.logo || "").match(/\/apps\/(\d+)\//);
          const appid = match ? Number(match[1]) : null;
          if (appid && item.name && !appMap.has(String(appid))) {
            appMap.set(String(appid), {
              id: appid,
              title: item.name,
              thumbnail: `https://shared.akamai.steamstatic.com/store_item_assets/steam/apps/${appid}/header.jpg`,
              is_free: false,
              price_text: ""
            });
          }
        }
      }
      await new Promise((r) => setTimeout(r, 300));
    }
  }

  return Array.from(appMap.values());
}

async function fetchSteamAppDetail(appid) {
  const url = `https://store.steampowered.com/api/appdetails?appids=${encodeURIComponent(appid)}&cc=${COUNTRY_CODE}&l=${LANGUAGE}`;
  const payload = await fetchJsonSafe(url);
  if (!payload || !payload[String(appid)] || !payload[String(appid)].success) {
    return null;
  }
  return payload[String(appid)].data || null;
}

async function run() {
  const existing = loadExistingGames();
  const mapById = new Map();

  for (const item of existing) {
    if (!item || item.id === undefined || item.id === null) continue;
    const key = String(item.id);
    if (!mapById.has(key)) {
      mapById.set(key, item);
    }
  }

  const discoveredList = await discoverSteamAppIds();
  let addedCount = 0;

  for (const item of discoveredList) {
    const key = String(item.id);
    if (!mapById.has(key)) {
      mapById.set(key, {
        id: item.id,
        title: item.title || `Steam App #${item.id}`,
        thumbnail: item.thumbnail || `https://shared.akamai.steamstatic.com/store_item_assets/steam/apps/${item.id}/header.jpg`,
        short_description: "",
        description: "",
        steam_url: `https://store.steampowered.com/app/${item.id}/`,
        genre: "PC Game",
        platform: "Windows PC",
        developer: "Developer Resmi",
        publisher: "Publisher Resmi",
        release_date: "",
        is_free: Boolean(item.is_free),
        price_text: item.price_text || (item.is_free ? "Free to Play" : "Cek Harga di Steam"),
        discount_percent: 0,
        screenshots: [],
        minimum_system_requirements: "",
        detail_enriched: false
      });
      addedCount++;
    }
  }

  const allGames = Array.from(mapById.values());
  const state = readJsonSafe(STATE_PATH, { cursor: 0 });
  const startCursor = typeof state.cursor === "number" ? state.cursor : 0;

  let enrichedCount = 0;
  let checked = 0;
  let idx = startCursor % Math.max(1, allGames.length);

  while (checked < allGames.length && enrichedCount < DETAIL_BATCH_SIZE) {
    const game = allGames[idx];
    if (game && !game.detail_enriched) {
      const detail = await fetchSteamAppDetail(game.id);
      if (detail) {
        if (detail.type && detail.type !== "game") {
          game.genre = detail.type.toUpperCase();
        }
        game.title = detail.name || game.title;
        game.thumbnail = detail.header_image || game.thumbnail;
        game.short_description = stripHtmlAndClean(detail.short_description);
        game.description = stripHtmlAndClean(detail.about_the_game || detail.detailed_description || detail.short_description);
        game.is_free = Boolean(detail.is_free);

        if (detail.is_free) {
          game.price_text = "Free to Play";
          game.discount_percent = 0;
        } else if (detail.price_overview) {
          game.price_text = detail.price_overview.final_formatted || game.price_text;
          game.discount_percent = Number(detail.price_overview.discount_percent || 0);
        }

        if (Array.isArray(detail.genres) && detail.genres.length > 0) {
          game.genre = detail.genres.map((g) => g.description).filter(Boolean).join(", ");
        }

        const plats = [];
        if (detail.platforms) {
          if (detail.platforms.windows) plats.push("Windows");
          if (detail.platforms.mac) plats.push("macOS");
          if (detail.platforms.linux) plats.push("Linux");
        }
        if (plats.length > 0) {
          game.platform = plats.join(" / ");
        }

        if (Array.isArray(detail.developers) && detail.developers.length > 0) {
          game.developer = detail.developers.join(", ");
        }
        if (Array.isArray(detail.publishers) && detail.publishers.length > 0) {
          game.publisher = detail.publishers.join(", ");
        }
        if (detail.release_date && detail.release_date.date) {
          game.release_date = detail.release_date.date;
        }

        if (Array.isArray(detail.screenshots)) {
          game.screenshots = detail.screenshots
            .slice(0, 6)
            .map((s) => s.path_thumbnail || s.path_full)
            .filter(Boolean);
        }

        if (detail.pc_requirements && detail.pc_requirements.minimum) {
          game.minimum_system_requirements = stripHtmlAndClean(detail.pc_requirements.minimum);
        }

        game.detail_enriched = true;
        enrichedCount++;
      } else {
        // Tandai sudah dicek agar tidak menyumbat antrean jika appid region-locked / tidak tersedia
        game.detail_enriched = true;
      }

      // Jeda aman agar tidak terkena rate limit Steam Store API
      await new Promise((r) => setTimeout(r, 1200));
    }

    idx = (idx + 1) % Math.max(1, allGames.length);
    checked++;
  }

  fs.writeFileSync(STATE_PATH, JSON.stringify({ cursor: idx }, null, 2) + "\n", "utf8");
  const shardNames = writeShards(allGames);

  console.log(
    `Selesai. Total: ${allGames.length} game Steam, Baru: ${addedCount}, Detail dilengkapi: ${enrichedCount}, Shards: ${shardNames.join(", ")}`
  );
}

run().catch((err) => {
  console.error("Fatal error:", err);
  process.exit(1);
});
