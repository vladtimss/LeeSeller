import { OzonStoreIdentifier } from '../../enums/ozon-store-identifier.enum';
import { prepareOutputDir, joinPath } from '../../../common/helpers/files/files.helper';
import { buildSemicolonCsvContent } from '../../helpers/ozon-csv.helper';
import { isNode } from '../../../common/helpers/runtime/runtime-env.helper';
import * as fs from 'fs';

/** Имя листа Google Sheets для GAS (общий лист по обоим магазинам) */
const OZON_STOCKS_SHEET_NAME = 'ozon-stocks-data';

function getStoreShortName(storeIdentifier: OzonStoreIdentifier): string {
    switch (storeIdentifier) {
        case OzonStoreIdentifier.LEESHOP:
            return 'lee';
        case OzonStoreIdentifier.POVAR:
            return 'povar';
        default:
            return storeIdentifier;
    }
}

/** Дата сегодня в YYYY-MM-DD для имени файла остатков */
function getTodayDate(): string {
    const d = new Date();
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
}

/**
 * Путь к файлу CSV остатков (Node) или имя листа для GAS.
 * Node: data/output/ozon-{store}-stocks-{date}.csv
 * GAS: ozon-stocks-data (общий лист с колонкой \"Магазин\")
 */
export function getOzonStocksFilePath(storeIdentifier: OzonStoreIdentifier): string {
    if (!isNode()) {
        return OZON_STOCKS_SHEET_NAME;
    }
    const outputDirResult = prepareOutputDir();
    const storeShort = getStoreShortName(storeIdentifier);
    const dateStr = getTodayDate();
    const fileName = `ozon-${storeShort}-stocks-${dateStr}.csv`;
    return joinPath(outputDirResult.pathOrId, fileName);
}

export function writeOzonStocksCsv(filePath: string, headers: string[], rows: (string | number)[][]): void {
    const content = buildSemicolonCsvContent(headers, rows);
    fs.writeFileSync(filePath, content, 'utf-8');
}

/**
 * Пауза между последовательными запросами к /v1/analytics/stocks.
 * Ozon отдаёт 429 с message "request rate limit per second", поэтому раздвигаем
 * соседние чанки больше, чем на 1 секунду. В Node пауза меньше — лимит тот же,
 * но overhead запроса выше и реального «подряд в одну секунду» обычно не случается.
 */
export const OZON_ANALYTICS_STOCKS_CHUNK_DELAY_MS_GAS = 1200;
export const OZON_ANALYTICS_STOCKS_CHUNK_DELAY_MS_NODE = 300;

/**
 * Кроссрантаймная задержка (Node: setTimeout, GAS: Utilities.sleep) — нужна между запросами,
 * чтобы не ловить per-second лимит Ozon.
 */
export function sleepMsOzon(ms: number): Promise<void> {
    if (isNode()) {
        return new Promise((resolve) => setTimeout(resolve, ms));
    }
    const Utilities = (
        globalThis as { Utilities?: { sleep: (milliseconds: number) => void } }
    ).Utilities;
    if (!Utilities) {
        throw new Error('Utilities не доступен. Убедитесь, что код запущен в Google Apps Script окружении.');
    }
    return new Promise((resolve) => {
        Utilities.sleep(ms);
        resolve();
    });
}
