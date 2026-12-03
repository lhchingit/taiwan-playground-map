// 把一個縣市的 places.json 寫進資料庫。整個流程在同一個交易裡，任何一步失敗就全部回滾。
// 可以重複執行：只有內容有變的列才會更新，重跑不會產生重複資料，也不會觸發多餘的 attrs 同步。
// 匯入不會改上線狀態（cities.launched_at）；上線／下線用 pnpm city（scripts/city.ts）。
import type { Sql, TransactionSql } from 'postgres';
import type { SeedFile } from '../../src/types/place';
import type { Bbox } from './bbox';
import type { NamingCandidate } from './naming';
import { toSeedRows } from './transform';

/** 使用者回報（P3）寫入的資料，seed 不可以覆蓋或刪除 */
const USER_SOURCE = 'user';

/** 試跑結束時丟出，讓交易回滾 */
class DryRunRollback extends Error {
  constructor(readonly summary: SeedSummary) {
    super('dry run');
  }
}

export interface SeedOptions {
  /** 在交易裡做完全部步驟，最後回滾，不寫入 */
  dryRun?: boolean;
  /** 刪除資料庫有、places.json 沒有的場地（有使用者回報資料的拒絕刪除），以及沒有用到的來源 */
  prune?: boolean;
  /**
   * 全部縣市種子檔的來源 id：只匯入一個縣市時，別的縣市的來源也不能刪。
   * 沒給就用這次匯入的種子檔。
   */
  keepSources?: readonly string[];
  /** 會員命名的待命名清單（scripts/seed/naming.ts）；沒給就不動 naming_candidates */
  naming?: readonly NamingCandidate[];
  /**
   * 這個檔案的縣市代碼。場地可能是 0 處（例如 OSM 遊戲場全部沒有名稱、都在待命名清單），
   * 這時沒辦法從場地看出是哪個縣市，所以由呼叫端告訴 runSeed。
   */
  city?: string;
}

export interface SeedSummary {
  dryRun: boolean;
  /** 匯入前、後各表筆數 */
  before: Record<string, number>;
  counts: Record<string, number>;
  /** 每個步驟新增／更新／刪除的列數 */
  changes: Record<string, number>;
  /** 這次匯入的縣市目前是否上線（匯入不會改變它） */
  launched: { code: string; launchedAt: string | null }[];
  knownAttrs: { id: string; name: string; y: number; n: number }[];
  bboxes: { code: string; bbox: number[]; source: 'places' | 'osm' }[];
  /** 資料庫裡有、places.json 沒有的場地（不自動刪除，交給人工確認） */
  orphanPlaces: string[];
  /** --prune 刪除的場地 */
  pruned: string[];
  /** --prune 時因為有使用者回報資料而拒絕刪除的場地（要人工處理） */
  pruneBlocked: string[];
  /** 不在任何縣市的種子檔、也沒有被引用的來源（沒加 --prune 時只列出） */
  orphanSources: string[];
  /** --prune 刪除的來源 */
  prunedSources: string[];
  /** 待命名清單：還沒決定的筆數；清單已經沒有、但有人投過票所以保留的 */
  naming: { open: number; kept: string[] } | null;
}

export async function runSeed(
  db: Sql,
  seed: SeedFile,
  osmBounds: Readonly<Record<string, Bbox>> = {},
  options: SeedOptions = {},
): Promise<SeedSummary> {
  const rows = toSeedRows(seed, osmBounds);
  const placeIds = rows.places.map((p) => p.id);
  const allCities = rows.cities.map((c) => c.code);
  // 這次匯入的縣市（用來找資料庫裡多出來的場地、整理待命名清單）：有場地的縣市，加上 0 處場地的這個檔案的縣市
  const seedCities = [
    ...new Set([
      ...rows.cities.filter((c) => c.bboxSource === 'places').map((c) => c.code),
      ...(options.city ? [options.city] : []),
    ]),
  ];

  const tableCounts = (sql: TransactionSql) => sql<Record<string, number>[]>`
      SELECT (SELECT count(*) FROM sources)::int AS sources,
             (SELECT count(*) FROM attribute_defs)::int AS attribute_defs,
             (SELECT count(*) FROM places)::int AS places,
             (SELECT count(*) FROM place_attributes)::int AS place_attributes,
             (SELECT count(*) FROM place_parking)::int AS place_parking`;

  const work = db.begin(async (sql) => {
    const [before] = await tableCounts(sql);
    const changes: Record<string, number> = {};

    // 1. 來源
    changes.sources = (
      await sql`
      INSERT INTO sources (id, label, url, kind)
      SELECT id, label, url, kind FROM jsonb_to_recordset(${sql.json(rows.sources)})
        AS x(id text, label text, url text, kind text)
      ON CONFLICT (id) DO UPDATE SET label = EXCLUDED.label, url = EXCLUDED.url, kind = EXCLUDED.kind
      WHERE (sources.label, sources.url, sources.kind)
        IS DISTINCT FROM (EXCLUDED.label, EXCLUDED.url, EXCLUDED.kind)`
    ).count;

    // 2. 屬性字典
    changes.attribute_defs = (
      await sql`
      INSERT INTO attribute_defs (key, label, category, group_name, sort_order)
      SELECT key, label, category, group_name, sort_order
      FROM jsonb_to_recordset(${sql.json(rows.attributeDefs)})
        AS x(key text, label text, category text, group_name text, sort_order smallint)
      ON CONFLICT (key) DO UPDATE SET label = EXCLUDED.label, category = EXCLUDED.category,
        group_name = EXCLUDED.group_name, sort_order = EXCLUDED.sort_order
      WHERE (attribute_defs.label, attribute_defs.category, attribute_defs.group_name, attribute_defs.sort_order)
        IS DISTINCT FROM (EXCLUDED.label, EXCLUDED.category, EXCLUDED.group_name, EXCLUDED.sort_order)`
    ).count;

    // 3. 縣市範圍（上線時間不在這裡改）
    changes.cities_bbox = 0;
    for (const c of rows.cities) {
      changes.cities_bbox += (
        await sql`
          UPDATE cities SET bbox = ${c.bbox}::numeric[]
          WHERE code = ${c.code} AND bbox IS DISTINCT FROM ${c.bbox}::numeric[]`
      ).count;
    }

    // 4. 場地（attrs 不寫，由 place_attributes 的 trigger 同步）
    //    開放時間、地面材質、費用、適合年齡、狀態的來源是使用者回報（審核後套用）時保留現有的值，跟屬性的規則一樣
    //    狀態連同預計恢復日期、原因、來源、確認日期一起保留（research.json 的 status 才會寫這四欄）
    changes.places_upserted = (
      await sql`
      INSERT INTO places (id, name, city, district, address, geom, size_class, area_ha, stay_bucket, stay_source,
                          age_min, age_max, fee, indoor, hours, surface, status, status_until, status_note,
                          status_source, status_verified_at, summary, coord_source,
                          listing_source, listing_verified_at)
      SELECT id, name, city, district, address,
             ST_SetSRID(ST_MakePoint(lng, lat), 4326)::geography,
             size_class, area_ha, stay_bucket, stay_source, age_min, age_max, fee, indoor, hours, surface, status,
             status_until, status_note, status_source, status_verified_at, summary,
             coord_source, listing_source, listing_verified_at
      FROM jsonb_to_recordset(${sql.json(rows.places)}) AS x(
        id text, name text, city text, district text, address text, lat float8, lng float8,
        size_class char(1), area_ha numeric, stay_bucket text, stay_source text, age_min smallint, age_max smallint,
        fee text, indoor boolean, hours text, surface text, status text, status_until date, status_note text,
        status_source text, status_verified_at date, summary text, coord_source text,
        listing_source text, listing_verified_at date)
      ON CONFLICT (id) DO UPDATE SET
        name = EXCLUDED.name, city = EXCLUDED.city, district = EXCLUDED.district, address = EXCLUDED.address,
        geom = EXCLUDED.geom, size_class = EXCLUDED.size_class, area_ha = EXCLUDED.area_ha, stay_bucket = EXCLUDED.stay_bucket,
        stay_source = EXCLUDED.stay_source,
        age_min = CASE WHEN places.age_source = ${USER_SOURCE} THEN places.age_min ELSE EXCLUDED.age_min END,
        age_max = CASE WHEN places.age_source = ${USER_SOURCE} THEN places.age_max ELSE EXCLUDED.age_max END,
        fee = CASE WHEN places.fee_source = ${USER_SOURCE} THEN places.fee ELSE EXCLUDED.fee END, indoor = EXCLUDED.indoor,
        hours = CASE WHEN places.hours_source = ${USER_SOURCE} THEN places.hours ELSE EXCLUDED.hours END,
        surface = CASE WHEN places.surface_source = ${USER_SOURCE} THEN places.surface ELSE EXCLUDED.surface END,
        status = CASE WHEN places.status_source = ${USER_SOURCE} THEN places.status ELSE EXCLUDED.status END,
        status_until = CASE WHEN places.status_source = ${USER_SOURCE} THEN places.status_until
                            ELSE EXCLUDED.status_until END,
        status_note = CASE WHEN places.status_source = ${USER_SOURCE} THEN places.status_note
                           ELSE EXCLUDED.status_note END,
        status_verified_at = CASE WHEN places.status_source = ${USER_SOURCE} THEN places.status_verified_at
                                  ELSE EXCLUDED.status_verified_at END,
        status_source = CASE WHEN places.status_source = ${USER_SOURCE} THEN places.status_source
                             ELSE EXCLUDED.status_source END,
        summary = EXCLUDED.summary, coord_source = EXCLUDED.coord_source,
        listing_source = EXCLUDED.listing_source, listing_verified_at = EXCLUDED.listing_verified_at,
        updated_at = now()
      WHERE (places.name, places.city, places.district, places.address, ST_AsEWKT(places.geom),
             places.size_class, places.area_ha, places.stay_bucket, places.stay_source, places.age_min, places.age_max,
             places.fee, places.indoor, places.hours, places.surface, places.status, places.status_until,
             places.status_note, places.status_source, places.status_verified_at, places.summary,
             places.coord_source, places.listing_source, places.listing_verified_at)
        IS DISTINCT FROM
            (EXCLUDED.name, EXCLUDED.city, EXCLUDED.district, EXCLUDED.address, ST_AsEWKT(EXCLUDED.geom),
             EXCLUDED.size_class, EXCLUDED.area_ha, EXCLUDED.stay_bucket, EXCLUDED.stay_source,
             CASE WHEN places.age_source = ${USER_SOURCE} THEN places.age_min ELSE EXCLUDED.age_min END,
             CASE WHEN places.age_source = ${USER_SOURCE} THEN places.age_max ELSE EXCLUDED.age_max END,
             CASE WHEN places.fee_source = ${USER_SOURCE} THEN places.fee ELSE EXCLUDED.fee END, EXCLUDED.indoor,
             CASE WHEN places.hours_source = ${USER_SOURCE} THEN places.hours ELSE EXCLUDED.hours END,
             CASE WHEN places.surface_source = ${USER_SOURCE} THEN places.surface ELSE EXCLUDED.surface END,
             CASE WHEN places.status_source = ${USER_SOURCE} THEN places.status ELSE EXCLUDED.status END,
             CASE WHEN places.status_source = ${USER_SOURCE} THEN places.status_until ELSE EXCLUDED.status_until END,
             CASE WHEN places.status_source = ${USER_SOURCE} THEN places.status_note ELSE EXCLUDED.status_note END,
             CASE WHEN places.status_source = ${USER_SOURCE} THEN places.status_source ELSE EXCLUDED.status_source END,
             CASE WHEN places.status_source = ${USER_SOURCE} THEN places.status_verified_at
                  ELSE EXCLUDED.status_verified_at END,
             EXCLUDED.summary, EXCLUDED.coord_source, EXCLUDED.listing_source, EXCLUDED.listing_verified_at)`
    ).count;

    // 5. 屬性：先刪掉 places.json 已經沒有的列（不動使用者回報的資料），再 upsert
    changes.place_attributes_deleted = (
      await sql`
      DELETE FROM place_attributes a
      WHERE a.place_id = ANY(${placeIds})
        AND a.source_id IS DISTINCT FROM ${USER_SOURCE}
        AND NOT EXISTS (
          SELECT 1 FROM jsonb_to_recordset(${sql.json(rows.placeAttributes)}) AS x(place_id text, key text)
          WHERE x.place_id = a.place_id AND x.key = a.key)`
    ).count;
    changes.place_attributes_upserted = (
      await sql`
      INSERT INTO place_attributes (place_id, key, value, note, source_id, verified_at)
      SELECT place_id, key, value, note, source_id, verified_at
      FROM jsonb_to_recordset(${sql.json(rows.placeAttributes)}) AS x(
        place_id text, key text, value char(1), note text, source_id text, verified_at date)
      ON CONFLICT (place_id, key) DO UPDATE SET value = EXCLUDED.value, note = EXCLUDED.note,
        source_id = EXCLUDED.source_id, verified_at = EXCLUDED.verified_at
      WHERE place_attributes.source_id IS DISTINCT FROM ${USER_SOURCE}
        AND (place_attributes.value, place_attributes.note, place_attributes.source_id, place_attributes.verified_at)
          IS DISTINCT FROM (EXCLUDED.value, EXCLUDED.note, EXCLUDED.source_id, EXCLUDED.verified_at)`
    ).count;

    // 6. 停車：每個場地維持一列 seed 資料（表沒有自然鍵，所以分三步，重跑時 id 不變）
    const parking = sql.json(rows.parking);
    const parkingCols = sql`AS x(place_id text, type text, fee text, spaces int, note text, source_id text, verified_at date)`;
    //   a. 不是剛好一列的（0 列或多列）先清掉
    changes.place_parking_deleted = (
      await sql`
      DELETE FROM place_parking pp
      WHERE pp.place_id = ANY(${placeIds}) AND pp.source_id IS DISTINCT FROM ${USER_SOURCE}
        AND (SELECT count(*) FROM place_parking o
             WHERE o.place_id = pp.place_id AND o.source_id IS DISTINCT FROM ${USER_SOURCE}) <> 1`
    ).count;
    //   b. 剩下的一列有變才更新
    changes.place_parking_updated = (
      await sql`
      UPDATE place_parking pp SET type = x.type, fee = x.fee, spaces = x.spaces, note = x.note,
        source_id = x.source_id, verified_at = x.verified_at
      FROM jsonb_to_recordset(${parking}) ${parkingCols}
      WHERE pp.place_id = x.place_id AND pp.source_id IS DISTINCT FROM ${USER_SOURCE}
        AND (pp.type, pp.fee, pp.spaces, pp.note, pp.source_id, pp.verified_at)
          IS DISTINCT FROM (x.type, x.fee, x.spaces, x.note, x.source_id, x.verified_at)`
    ).count;
    //   c. 沒有的補上
    changes.place_parking_inserted = (
      await sql`
      INSERT INTO place_parking (place_id, type, fee, spaces, note, source_id, verified_at)
      SELECT x.place_id, x.type, x.fee, x.spaces, x.note, x.source_id, x.verified_at
      FROM jsonb_to_recordset(${parking}) ${parkingCols}
      WHERE NOT EXISTS (SELECT 1 FROM place_parking pp
                        WHERE pp.place_id = x.place_id AND pp.source_id IS DISTINCT FROM ${USER_SOURCE})`
    ).count;

    // 6.5 從種子資料拿掉的場地（--prune 才刪除；有使用者回報資料的不刪，交給人工）
    const orphanRows = await sql<{ id: string; protected: boolean }[]>`
      SELECT p.id,
             (EXISTS (SELECT 1 FROM place_attributes a WHERE a.place_id = p.id AND a.source_id = ${USER_SOURCE})
              OR EXISTS (SELECT 1 FROM place_parking pp WHERE pp.place_id = p.id AND pp.source_id = ${USER_SOURCE})
              OR EXISTS (SELECT 1 FROM edit_suggestions e WHERE e.place_id = p.id)
              OR ${USER_SOURCE} IN (p.hours_source, p.surface_source, p.status_source, p.fee_source, p.age_source)) AS protected
      FROM places p
      WHERE p.city = ANY(${seedCities}) AND NOT (p.id = ANY(${placeIds})) AND p.id NOT LIKE 'test-%'
        -- 由使用者建議、會員命名建立的場地在匯出前不在 places.json（decisions D19、D23）：不警告、不刪除
        AND p.created_from_suggestion IS NULL AND NOT p.created_from_naming
      ORDER BY p.id`;
    const pruned = options.prune ? orphanRows.filter((o) => !o.protected).map((o) => o.id) : [];
    const pruneBlocked = options.prune
      ? orphanRows.filter((o) => o.protected).map((o) => o.id)
      : [];
    // 屬性、停車會跟著刪（ON DELETE CASCADE）
    changes.places_pruned =
      pruned.length > 0 ? (await sql`DELETE FROM places WHERE id = ANY(${pruned})`).count : 0;

    // 6.55 沒有用到的來源：不在任何縣市的種子檔、也沒有被引用（--prune 才刪除；排在刪除場地之後，
    // 被刪掉的場地原本用的來源同一次就能清掉）。'user' 是會員回報，一律保留。
    const keep = [...(options.keepSources ?? rows.sources.map((s) => s.id)), USER_SOURCE];
    const orphanSources = (
      await sql<{ id: string }[]>`
      SELECT s.id FROM sources s
      WHERE NOT (s.id = ANY(${keep}))
        AND NOT EXISTS (SELECT 1 FROM place_attributes a WHERE a.source_id = s.id)
        AND NOT EXISTS (SELECT 1 FROM place_parking pp WHERE pp.source_id = s.id)
        AND NOT EXISTS (SELECT 1 FROM places p
                        WHERE s.id IN (p.hours_source, p.surface_source, p.status_source,
                                       p.listing_source, p.fee_source, p.age_source))
      ORDER BY s.id`
    ).map((r) => r.id);
    const prunedSources = options.prune ? orphanSources : [];
    changes.sources_pruned =
      prunedSources.length > 0
        ? (await sql`DELETE FROM sources WHERE id = ANY(${prunedSources})`).count
        : 0;

    // 6.6 待命名清單（decisions D23）：新的加入；還沒決定的更新座標與提示；已經決定的不動
    let naming: SeedSummary['naming'] = null;
    if (options.naming) {
      const list = sql.json(options.naming as unknown as Parameters<typeof sql.json>[0]);
      const cols = sql`AS x(id text, city text, osm_ref text, district text, lat float8, lng float8, nearby jsonb)`;
      changes.naming_upserted = (
        await sql`
        INSERT INTO naming_candidates (id, city, osm_ref, district, geom, nearby)
        SELECT id, city, osm_ref, district, ST_SetSRID(ST_MakePoint(lng, lat), 4326)::geography, nearby
        FROM jsonb_to_recordset(${list}) ${cols}
        WHERE NOT EXISTS (SELECT 1 FROM places p WHERE p.id = x.id)
        ON CONFLICT (id) DO UPDATE SET district = EXCLUDED.district, geom = EXCLUDED.geom, nearby = EXCLUDED.nearby
        WHERE naming_candidates.status = 'open'
          AND (naming_candidates.district, ST_AsEWKT(naming_candidates.geom), naming_candidates.nearby)
            IS DISTINCT FROM (EXCLUDED.district, ST_AsEWKT(EXCLUDED.geom), EXCLUDED.nearby)`
      ).count;
      const ids = options.naming.map((c) => c.id);
      // 清單已經沒有、而且已經是場地（例如用本機工具命名後匯入）：標成匯入時已命名
      changes.naming_imported = (
        await sql`
        UPDATE naming_candidates c SET status = 'named', resolved_by = 'import', resolved_at = now(),
          resolved_name = (SELECT name FROM places p WHERE p.id = c.id)
        WHERE c.city = ANY(${seedCities}) AND c.status = 'open' AND NOT (c.id = ANY(${ids}))
          AND EXISTS (SELECT 1 FROM places p WHERE p.id = c.id)`
      ).count;
      // 清單已經沒有、還沒決定、也沒人投票的（例如被自動排除、被排除）：刪除
      changes.naming_deleted = (
        await sql`
        DELETE FROM naming_candidates c
        WHERE c.city = ANY(${seedCities}) AND c.status = 'open' AND NOT (c.id = ANY(${ids}))
          AND NOT EXISTS (SELECT 1 FROM naming_votes v WHERE v.candidate_id = c.id)`
      ).count;
      const kept = await sql<{ id: string }[]>`
        SELECT id FROM naming_candidates c
        WHERE c.city = ANY(${seedCities}) AND c.status = 'open' AND NOT (c.id = ANY(${ids})) ORDER BY id`;
      const [open] = await sql<{ n: number }[]>`
        SELECT count(*)::int AS n FROM naming_candidates WHERE city = ANY(${seedCities}) AND status = 'open'`;
      naming = { open: open?.n ?? 0, kept: kept.map((k) => k.id) };
    }

    // 7. 檢查 places.attrs 與 place_attributes 一致（trigger 負責同步，這裡只驗證）
    const drift = await sql<{ id: string }[]>`
      SELECT p.id FROM places p
      LEFT JOIN (SELECT place_id, jsonb_object_agg(key, value) AS agg FROM place_attributes
                 WHERE value IN ('y', 'n') GROUP BY place_id) a ON a.place_id = p.id
      WHERE p.attrs IS DISTINCT FROM COALESCE(a.agg, '{}'::jsonb)`;
    if (drift.length > 0) {
      throw new Error(
        `places.attrs 與 place_attributes 不一致：${drift.map((d) => d.id).join(', ')}`,
      );
    }

    // 8. 摘要
    const [counts] = await tableCounts(sql);
    const launched = await sql<{ code: string; launchedAt: string | null }[]>`
      SELECT code, launched_at::text AS "launchedAt" FROM cities
      WHERE code = ANY(${seedCities}) ORDER BY code`;
    const knownAttrs = await sql<{ id: string; name: string; y: number; n: number }[]>`
      SELECT p.id, p.name,
             count(*) FILTER (WHERE a.value = 'y')::int AS y,
             count(*) FILTER (WHERE a.value = 'n')::int AS n
      FROM places p LEFT JOIN place_attributes a ON a.place_id = p.id
      WHERE p.id = ANY(${placeIds})
      GROUP BY p.id, p.name ORDER BY y DESC, p.id`;
    const bboxes = await sql<{ code: string; bbox: number[] }[]>`
      SELECT code, bbox::float8[] AS bbox FROM cities WHERE code = ANY(${allCities}) ORDER BY code`;

    const sourceOf = new Map(rows.cities.map((c) => [c.code, c.bboxSource]));
    const summary: SeedSummary = {
      dryRun: options.dryRun === true,
      before: before ?? {},
      counts: counts ?? {},
      changes,
      launched,
      knownAttrs,
      bboxes: bboxes.map((b) => ({ ...b, source: sourceOf.get(b.code) ?? 'places' })),
      orphanPlaces: orphanRows.map((o) => o.id).filter((id) => !pruned.includes(id)),
      pruned,
      pruneBlocked,
      orphanSources: orphanSources.filter((id) => !prunedSources.includes(id)),
      prunedSources,
      naming,
    };
    // 試跑：丟出特殊錯誤讓交易回滾，摘要照樣回傳
    if (options.dryRun) throw new DryRunRollback(summary);
    return summary;
  });

  try {
    return await work;
  } catch (e) {
    if (e instanceof DryRunRollback) return e.summary;
    throw e;
  }
}
