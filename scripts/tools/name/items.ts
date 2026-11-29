// 人工命名工具要處理的清單（跟 scripts/fetch_osm_nearby.py 的 queue() 相同）：
//   - data/review/<縣市>/unnamed.csv：沒有名稱的 OSM 遊戲場
//   - data/review/<縣市>/osm-near-official.csv（桃園、臺南、臺北）：離官方場地很近、名稱不同（同一處就排除，不同處就命名）
//   - data/review/tpe/odd-names.csv：名稱是用地編號（只能命名）
//   - data/review/tnn/named-suspicious.csv：OSM 上有名稱但不像公共遊戲場（是就照名稱命名，不是就排除）
// 附近的 OSM 名稱來自 data/raw/<縣市>/osm-nearby.json（只是提示）；已經處理的結果來自 manual-names.tsv
// （臺北市的 OSM 遊戲場另外存在 osm-manual-names.tsv，見 namesFileFor）。
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseNamesFile, type KeyColumn, type NameEntry } from './names-file';

export interface City {
  code: string;
  name: string;
  key: KeyColumn;
  allowExclude: boolean;
  /** 命名完成後要執行的匯入指令 */
  importCmd: string;
  /** 主要的鍵不是 OSM 的縣市（臺北市）：OSM 遊戲場的命名或排除另外存在 data/raw/<縣市>/ 的這個檔（鍵是 OSM，可以排除） */
  osmNames?: string;
}

export const CITIES: readonly City[] = [
  {
    code: 'hsq',
    name: '新竹縣',
    key: 'OSM',
    allowExclude: true,
    importCmd: 'python scripts/import_osm_city.py hsq',
  },
  {
    code: 'tyc',
    name: '桃園市',
    key: 'OSM',
    allowExclude: true,
    importCmd: 'python scripts/import_tycg.py',
  },
  {
    code: 'mlc',
    name: '苗栗縣',
    key: 'OSM',
    allowExclude: true,
    importCmd: 'python scripts/import_osm_city.py mlc',
  },
  {
    code: 'tpe',
    name: '臺北市',
    key: '編號',
    allowExclude: false,
    importCmd: 'python scripts/import_pkl.py',
    osmNames: 'osm-manual-names.tsv',
  },
  {
    code: 'nwt',
    name: '新北市',
    key: 'OSM',
    allowExclude: true,
    importCmd: 'python scripts/import_osm_city.py nwt',
  },
  {
    code: 'txg',
    name: '臺中市',
    key: 'OSM',
    allowExclude: true,
    importCmd: 'python scripts/import_osm_city.py txg',
  },
  {
    code: 'khh',
    name: '高雄市',
    key: 'OSM',
    allowExclude: true,
    importCmd: 'python scripts/import_osm_city.py khh',
  },
  {
    code: 'tnn',
    name: '臺南市',
    key: 'OSM',
    allowExclude: true,
    importCmd: 'python scripts/import_tnn.py',
  },
  {
    code: 'cyi',
    name: '嘉義市',
    key: 'OSM',
    allowExclude: true,
    importCmd: 'python scripts/import_osm_city.py cyi',
  },
  {
    code: 'chw',
    name: '彰化縣',
    key: 'OSM',
    allowExclude: true,
    importCmd: 'python scripts/import_osm_city.py chw',
  },
  {
    code: 'pif',
    name: '屏東縣',
    key: 'OSM',
    allowExclude: true,
    importCmd: 'python scripts/import_osm_city.py pif',
  },
  {
    code: 'yun',
    name: '雲林縣',
    key: 'OSM',
    allowExclude: true,
    importCmd: 'python scripts/import_osm_city.py yun',
  },
  {
    code: 'ila',
    name: '宜蘭縣',
    key: 'OSM',
    allowExclude: true,
    importCmd: 'python scripts/import_osm_city.py ila',
  },
  {
    code: 'cyq',
    name: '嘉義縣',
    key: 'OSM',
    allowExclude: true,
    importCmd: 'python scripts/import_osm_city.py cyq',
  },
  {
    code: 'nan',
    name: '南投縣',
    key: 'OSM',
    allowExclude: true,
    importCmd: 'python scripts/import_osm_city.py nan',
  },
  {
    code: 'hua',
    name: '花蓮縣',
    key: 'OSM',
    allowExclude: true,
    importCmd: 'python scripts/import_osm_city.py hua',
  },
  {
    code: 'ttt',
    name: '臺東縣',
    key: 'OSM',
    allowExclude: true,
    importCmd: 'python scripts/import_osm_city.py ttt',
  },
  {
    code: 'kee',
    name: '基隆市',
    key: 'OSM',
    allowExclude: true,
    importCmd: 'python scripts/import_osm_city.py kee',
  },
  {
    code: 'pen',
    name: '澎湖縣',
    key: 'OSM',
    allowExclude: true,
    importCmd: 'python scripts/import_osm_city.py pen',
  },
  {
    code: 'kin',
    name: '金門縣',
    key: 'OSM',
    allowExclude: true,
    importCmd: 'python scripts/import_osm_city.py kin',
  },
  {
    code: 'lie',
    name: '連江縣',
    key: 'OSM',
    allowExclude: true,
    importCmd: 'python scripts/import_osm_city.py lie',
  },
];

export interface Nearby {
  name: string;
  kind: string;
  osm: string;
  distance_m: number;
}

export interface NameItem {
  city: string;
  key: string;
  kind: 'unnamed' | 'near-official' | 'odd-name' | 'suspicious';
  lat: number;
  lng: number;
  district: string;
  /** 離官方場地很近：官方場地與距離；用地編號：原本的名稱 */
  context: string;
  /** OSM 物件的網址（臺北的用地編號沒有） */
  osmUrl: string | null;
  /** 能不能排除（臺北市：用地編號不能，OSM 遊戲場可以） */
  allowExclude: boolean;
  nearby: Nearby[];
  done: NameEntry | null;
}

/** 讀 CSV（有 BOM、欄位裡可能有逗號與引號） */
export function parseCsv(text: string): Record<string, string>[] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  const s = text.replace(/^\uFEFF/, '');
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quoted) {
      if (c === '"' && s[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (c === '"') quoted = false;
      else cell += c;
    } else if (c === '"') quoted = true;
    else if (c === ',') {
      row.push(cell);
      cell = '';
    } else if (c === '\n' || c === '\r') {
      if (c === '\r' && s[i + 1] === '\n') i++;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
    } else cell += c;
  }
  if (cell !== '' || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }
  const [head = [], ...body] = rows.filter((r) => r.some((c) => c.trim() !== ''));
  return body.map((r) => Object.fromEntries(head.map((h, i) => [h, r[i] ?? ''])));
}

const OSM_TYPE: Record<string, string> = { n: 'node', w: 'way', r: 'relation' };
export const osmUrl = (ref: string) =>
  OSM_TYPE[ref[0] ?? '']
    ? `https://www.openstreetmap.org/${OSM_TYPE[ref[0]!]}/${ref.slice(1)}`
    : null;

const readCsv = (path: string) => (existsSync(path) ? parseCsv(readFileSync(path, 'utf8')) : []);

export const namesPath = (city: string) => `data/raw/${city}/manual-names.tsv`;

/** 命名結果檔：路徑（相對 repo）、鍵、能不能排除 */
export interface NamesFile {
  path: string;
  key: KeyColumn;
  allowExclude: boolean;
}

/** 一個項目的命名結果存在哪個檔：臺北市的用地編號存 manual-names.tsv（鍵是編號），OSM 遊戲場存 osmNames */
export function namesFileFor(city: City, kind: NameItem['kind']): NamesFile {
  if (city.osmNames && kind !== 'odd-name') {
    return { path: `data/raw/${city.code}/${city.osmNames}`, key: 'OSM', allowExclude: true };
  }
  return { path: namesPath(city.code), key: city.key, allowExclude: city.allowExclude };
}

/** 存 OSM 遊戲場命名的檔（會員命名寫回 repo 用）；沒有 OSM 遊戲場的縣市是 null */
export function osmNamesFile(city: City): NamesFile | null {
  if (city.key === 'OSM') return namesFileFor(city, 'unnamed');
  return city.osmNames ? namesFileFor(city, 'unnamed') : null;
}

export function readNamesFile(root: string, path: string): NameEntry[] {
  const full = join(root, path);
  return existsSync(full) ? parseNamesFile(readFileSync(full, 'utf8')) : [];
}

/** 縣市所有命名結果檔的內容（臺北市是兩個檔合起來） */
export function readNames(root: string, city: string): NameEntry[] {
  const c = CITIES.find((x) => x.code === city);
  const paths = [namesPath(city), ...(c?.osmNames ? [`data/raw/${city}/${c.osmNames}`] : [])];
  return paths.flatMap((p) => readNamesFile(root, p));
}

export function loadItems(root: string, city: string): NameItem[] {
  const review = join(root, 'data/review', city);
  const nearbyPath = join(root, 'data/raw', city, 'osm-nearby.json');
  const nearby: Record<string, Nearby[]> = existsSync(nearbyPath)
    ? (JSON.parse(readFileSync(nearbyPath, 'utf8')) as { nearby: Record<string, Nearby[]> }).nearby
    : {};
  const done = new Map(readNames(root, city).map((e) => [e.key, e]));
  const base = (key: string) => ({
    city,
    key,
    nearby: nearby[key] ?? [],
    done: done.get(key) ?? null,
  });
  const items: Omit<NameItem, 'allowExclude'>[] = [];

  for (const r of readCsv(join(review, 'unnamed.csv'))) {
    items.push({
      ...base(r.OSM ?? ''),
      kind: 'unnamed',
      lat: Number(r['緯度']),
      lng: Number(r['經度']),
      district: r['行政區'] ?? '',
      context: '',
      osmUrl: osmUrl(r.OSM ?? ''),
    });
  }

  const near = readCsv(join(review, 'osm-near-official.csv'));
  if (near.length > 0) {
    const osm = JSON.parse(readFileSync(join(root, 'data/raw', city, 'osm.json'), 'utf8')) as {
      playgrounds: { ref: string; lat: number; lng: number }[];
    };
    const at = new Map(osm.playgrounds.map((p) => [p.ref, p]));
    for (const r of near) {
      const p = at.get(r.OSM ?? '');
      if (!p) continue;
      items.push({
        ...base(r.OSM ?? ''),
        kind: 'near-official',
        lat: p.lat,
        lng: p.lng,
        district: '',
        context: `離官方場地「${r['官方場地']}」${r['距離']}；所在公園：${r['所在公園'] || '（無）'}`,
        osmUrl: osmUrl(r.OSM ?? ''),
      });
    }
  }

  for (const r of readCsv(join(review, 'named-suspicious.csv'))) {
    items.push({
      ...base(r.OSM ?? ''),
      kind: 'suspicious',
      lat: Number(r['緯度']),
      lng: Number(r['經度']),
      district: r['行政區'] ?? '',
      context: `OSM 上的名稱是「${r['OSM 名稱']}」，看起來不像公共遊戲場：是的話照名稱命名，不是就排除`,
      osmUrl: osmUrl(r.OSM ?? ''),
    });
  }

  for (const r of readCsv(join(review, 'odd-names.csv'))) {
    items.push({
      ...base(r['編號'] ?? ''),
      kind: 'odd-name',
      lat: Number(r['緯度']),
      lng: Number(r['經度']),
      district: r['行政區'] ?? '',
      context: `原本的名稱是用地編號「${r['名稱']}」`,
      osmUrl: null,
    });
  }
  const c = CITIES.find((x) => x.code === city);
  return items.map((i) => ({
    ...i,
    allowExclude: c ? namesFileFor(c, i.kind).allowExclude : false,
  }));
}

export function loadAll(root: string) {
  return CITIES.map((c) => ({ city: c, items: loadItems(root, c.code) })).filter(
    (x) => x.items.length > 0,
  );
}
