import { WBStoreIdentifier } from '../../enums/wb-store-identifier.enum';
import { logger } from '../../../common/helpers/logs/logger';
import {
    getPeriod,
    getPeriod28,
    SelectedPeriod,
    generateReportId,
    buildStockReportParams,
    getWBStocksFilePath,
    extractCsvFromZip,
    sleepMs,
    WB_STOCKS_DOWNLOAD_INTERVAL_MS,
    WB_STOCKS_REPORT_REQUEST_INTERVAL_MS,
} from './wb-stocks.helpers';
import { getRuntimeEnvironment } from '../../../common/helpers/runtime/runtime-env.helper';
import {
    createStockHistoryReport,
    waitForBothStockReportsReady,
    downloadStockReportFile,
} from '../../services/wb-api-service';
import { StockHistoryReportRequest } from './wb-stocks.types';
import { writeCsvFile } from '../../../common/helpers/files/files.helper';
import { WriteMode } from '../../../common/helpers/files/files.types';
import { isNode } from '../../../common/helpers/runtime/runtime-env.helper';
import { getWBStoreDisplayName } from '../../helpers/wb.helpers';

/**
 * Главная функция фичи wb-stocks
 * Получает отчет об остатках из WB Analytics API и создает CSV отчет
 * @param storeIdentifier - Идентификатор магазина WB
 * @param selectedPeriod - Опциональный период для запроса. Если не указан, используется текущая дата по МСК
 * @throws Error если токен не найден или произошла ошибка при запросе к API
 */
export async function wbStocksByStore(
    storeIdentifier: WBStoreIdentifier,
    selectedPeriod?: SelectedPeriod,
): Promise<void> {
    try {
        // Проверяем окружение выполнения перед запуском фичи
        const runtimeEnv = getRuntimeEnvironment();
        logger.info('🔧 Окружение выполнения: ' + runtimeEnv);

        logger.info('🚀 Запуск wb-stocks для ' + storeIdentifier);

        // 1. Периоды: 7 дней (основной) и 28 дней (для OrdersCount/OrdersSum за 28 дней)
        const period7 = getPeriod(selectedPeriod);
        const period28 = getPeriod28(selectedPeriod);
        logger.info('📅 Период 7 дней: ' + period7.start + ' - ' + period7.end);
        logger.info('📅 Период 28 дней: ' + period28.start + ' - ' + period28.end);

        // 2. Создаём две задачи с интервалом 20 сек (лимит API)
        const reportId7 = generateReportId();
        const reportId28 = generateReportId();

        const request7: StockHistoryReportRequest = {
            id: reportId7,
            reportType: 'STOCK_HISTORY_REPORT_CSV',
            params: buildStockReportParams(period7),
        };
        const request28: StockHistoryReportRequest = {
            id: reportId28,
            reportType: 'STOCK_HISTORY_REPORT_CSV',
            params: buildStockReportParams(period28),
        };

        await createStockHistoryReport(storeIdentifier, request7);
        logger.info(
            '⏳ Ожидание ' + WB_STOCKS_REPORT_REQUEST_INTERVAL_MS / 1000 + ' сек перед вторым запросом (лимит API)...',
        );
        await sleepMs(WB_STOCKS_REPORT_REQUEST_INTERVAL_MS);
        await createStockHistoryReport(storeIdentifier, request28);

        // 3. Ожидаем готовности обоих отчётов (один GET списка за такт — меньше 429 per seller)
        await waitForBothStockReportsReady(storeIdentifier, reportId7, reportId28);

        // 4. Скачиваем отчёты последовательно с паузой (параллель — 504; подряд без паузы — 429)
        logger.info('📥 Скачивание отчётов...');
        const zipBuffer7 = await downloadStockReportFile(storeIdentifier, reportId7);
        logger.info(
            '⏳ Ожидание ' + WB_STOCKS_DOWNLOAD_INTERVAL_MS / 1000 + ' сек перед вторым скачиванием (лимит API)...',
        );
        await sleepMs(WB_STOCKS_DOWNLOAD_INTERVAL_MS);
        const zipBuffer28 = await downloadStockReportFile(storeIdentifier, reportId28);

        logger.info('📦 Извлечение CSV из ZIP...');
        const [csvContent7, csvContent28] = await Promise.all([
            extractCsvFromZip(zipBuffer7),
            extractCsvFromZip(zipBuffer28),
        ]);

        if (!csvContent7 || csvContent7.trim().length === 0) {
            logger.info('⚠️  CSV отчёта за 7 дней пуст.');
            return;
        }

        const lines7 = splitCsvRows(csvContent7);
        const lines28 = splitCsvRows(csvContent28);
        if (lines7.length === 0) {
            logger.info('⚠️  CSV за 7 дней не содержит данных.');
            return;
        }

        const headers7 = parseCsvLine(lines7[0]);
        const rows7 = lines7
            .slice(1)
            .map((line) => parseCsvLine(line))
            .filter((row) => !isCsvRowFullyEmpty(row));
        const headers28 = lines28.length > 0 ? parseCsvLine(lines28[0]) : [];
        const rows28 =
            lines28.length > 1
                ? lines28
                    .slice(1)
                    .map((line) => parseCsvLine(line))
                    .filter((row) => !isCsvRowFullyEmpty(row))
                : [];

        const { headers, rows } = mergeStocksReportsWithOrders7And28(headers7, rows7, headers28, rows28);
        logger.info('📊 Получено строк данных: ' + rows.length);

        // 5. Формируем путь к файлу / имя листа и сохраняем
        const filePathOrSheetName = getWBStocksFilePath(period7, storeIdentifier);
        const storeName = getWBStoreDisplayName(storeIdentifier);

        const exportDate = new Date();
        const dd = String(exportDate.getDate()).padStart(2, '0');
        const mm = String(exportDate.getMonth() + 1).padStart(2, '0');
        const yyyy = exportDate.getFullYear();
        const hours = exportDate.getHours();
        const minutes = String(exportDate.getMinutes()).padStart(2, '0');
        const seconds = String(exportDate.getSeconds()).padStart(2, '0');
        const exportTimestamp = `${dd}.${mm}.${yyyy} ${hours}:${minutes}:${seconds}`;

        if (isNode()) {
            writeCsvFile(filePathOrSheetName, headers, rows, WriteMode.OVERWRITE);
            logger.info('✅ CSV файл сохранен: ' + filePathOrSheetName + ' (' + rows.length + ' строк)');
        } else {
            const sheetHeaders = ['Магазин', 'Дата выгрузки', ...headers];
            const allRows = rows.map((row) => [storeName, exportTimestamp, ...row]);
            writeWBStocksToSheetGAS(filePathOrSheetName, sheetHeaders, allRows, storeName);
            logger.info('✅ Данные записаны в лист: ' + filePathOrSheetName + ' (' + allRows.length + ' строк)');
        }

        logger.success('✓ Выполнение завершено успешно');
    } catch (error) {
        const errorMessage = error instanceof Error ? error.message : String(error);
        logger.error('❌ Ошибка при выполнении wb-stocks: ' + errorMessage);
        if (error instanceof Error && error.stack) {
            logger.error('Stack trace: ' + error.stack);
        }
        throw error;
    }
}

/** Имена колонок заказов в отчёте WB (переименуем в *, 7 и добавим *, 28). */
const ORDERS_COUNT_HEADER = 'OrdersCount';
const ORDERS_SUM_HEADER = 'OrdersSum';
/** Ключ для ВПР: один товар/размер на одном складе. Availability не входит, так как WB меняет его между периодами. */
const KEY_HEADERS = ['VendorCode', 'NmID', 'ChrtID', 'RegionName', 'OfficeName'] as const;

/**
 * Сливает отчёты за 7 и 28 дней.
 * 28-дневный отчёт берём как полную базу строк, чтобы не потерять склады, где за 7 дней уже нет строки,
 * но за 28 дней были заказы. 7-дневные OrdersCount/OrdersSum подставляем по ключу товара/склада.
 */
function mergeStocksReportsWithOrders7And28(
    headers7: string[],
    rows7: string[][],
    headers28: string[],
    rows28: string[][],
): { headers: string[]; rows: string[][] } {
    const idxOrdersCount28 = headers28.indexOf(ORDERS_COUNT_HEADER);
    const idxOrdersSum28 = headers28.indexOf(ORDERS_SUM_HEADER);
    const idxOrdersCount7 = headers7.indexOf(ORDERS_COUNT_HEADER);
    const idxOrdersSum7 = headers7.indexOf(ORDERS_SUM_HEADER);

    const idxKey7 = KEY_HEADERS.map((name) => headers7.indexOf(name));
    const idxKey28 = KEY_HEADERS.map((name) => headers28.indexOf(name));

    const keyComplete =
        idxKey7.every((i) => i >= 0) &&
        idxKey28.every((i) => i >= 0) &&
        idxOrdersCount7 >= 0 &&
        idxOrdersSum7 >= 0 &&
        idxOrdersCount28 >= 0 &&
        idxOrdersSum28 >= 0;

    const map7ByKey = new Map<string, StockOrdersByPeriod>();
    const row7ByKey = new Map<string, string[]>();
    const map28ByKey = new Map<string, StockOrdersByPeriod>();
    if (keyComplete) {
        for (const row of rows7) {
            const key = buildRowKey(row, idxKey7);
            addStockOrdersByPeriod(map7ByKey, key, row, idxOrdersCount7, idxOrdersSum7);
            if (!row7ByKey.has(key)) {
                row7ByKey.set(key, row);
            }
        }

        for (const row of rows28) {
            const key = buildRowKey(row, idxKey28);
            addStockOrdersByPeriod(map28ByKey, key, row, idxOrdersCount28, idxOrdersSum28);
        }
    }

    const newHeaders = headers7.map((h) => {
        if (h === ORDERS_COUNT_HEADER) {
            return 'OrdersCount, 7';
        }
        if (h === ORDERS_SUM_HEADER) {
            return 'OrdersSum, 7';
        }
        return h;
    });
    newHeaders.push('OrdersCount, 28', 'OrdersSum, 28');

    const newRows: string[][] = [];
    const usedKeys = new Set<string>();

    if (!keyComplete) {
        for (const row7 of rows7) {
            newRows.push([...row7, '', '']);
        }

        return { headers: newHeaders, rows: newRows };
    }

    for (const row28 of rows28) {
        const key = buildRowKey(row28, idxKey28);
        const row7Orders = map7ByKey.get(key);
        const row28Orders = map28ByKey.get(key);
        const row7 = row7ByKey.get(key);
        const baseRow = row7 ? [...row7] : convertRowToHeaders(row28, headers28, headers7);

        baseRow[idxOrdersCount7] = row7Orders?.count ?? '0';
        baseRow[idxOrdersSum7] = row7Orders?.sum ?? '0';

        newRows.push([...baseRow, row28Orders?.count ?? '0', row28Orders?.sum ?? '0']);
        usedKeys.add(key);
    }

    for (const row7 of rows7) {
        const key = buildRowKey(row7, idxKey7);
        if (usedKeys.has(key)) {
            continue;
        }

        newRows.push([...row7, '0', '0']);
    }

    return { headers: newHeaders, rows: newRows };
}

interface StockOrdersByPeriod {
    count: string;
    sum: string;
}

function splitCsvRows(csvContent: string): string[] {
    return csvContent.split(/\r?\n/u).filter((line) => line.trim() !== '');
}

function isCsvRowFullyEmpty(row: string[]): boolean {
    return row.every((cell) => String(cell ?? '').trim() === '');
}

function buildRowKey(row: string[], keyIndexes: number[]): string {
    return keyIndexes.map((index) => String(row[index] ?? '').trim()).join('\t');
}

function addStockOrdersByPeriod(
    target: Map<string, StockOrdersByPeriod>,
    key: string,
    row: string[],
    countIndex: number,
    sumIndex: number,
): void {
    const current = target.get(key);
    const count = row[countIndex] ?? '';
    const sum = row[sumIndex] ?? '';

    if (!current) {
        target.set(key, { count, sum });
        return;
    }

    target.set(key, {
        count: sumNumericStrings(current.count, count),
        sum: sumNumericStrings(current.sum, sum),
    });
}

function sumNumericStrings(left: string, right: string): string {
    const total = parseLocaleNumber(left) + parseLocaleNumber(right);
    return Number.isInteger(total) ? String(total) : String(total).replace('.', ',');
}

function parseLocaleNumber(value: string): number {
    const normalized = value.trim().replace(',', '.');
    if (!normalized) {
        return 0;
    }

    const parsed = Number(normalized);
    return Number.isFinite(parsed) ? parsed : 0;
}

function convertRowToHeaders(row: string[], sourceHeaders: string[], targetHeaders: string[]): string[] {
    return targetHeaders.map((header) => {
        const sourceIndex = sourceHeaders.indexOf(header);
        return sourceIndex >= 0 ? (row[sourceIndex] ?? '') : '';
    });
}

/**
 * Парсит строку CSV в массив значений
 * Обрабатывает кавычки, экранированные кавычки, запятые внутри кавычек
 */
function parseCsvLine(line: string): string[] {
    const values: string[] = [];
    let current = '';
    let inQuotes = false;

    for (let i = 0; i < line.length; i++) {
        const char = line[i];

        if (char === '"') {
            if (inQuotes && line[i + 1] === '"') {
                current += '"';
                i++;
            } else {
                inQuotes = !inQuotes;
            }
        } else if (char === ',' && !inQuotes) {
            values.push(current);
            current = '';
        } else {
            current += char;
        }
    }

    values.push(current);
    return values;
}

/**
 * Записывает данные остатков в лист wb-stocks-data для GAS: удаляет строки по магазину, дописывает новые в конец.
 */
function writeWBStocksToSheetGAS(
    sheetName: string,
    headers: string[],
    rows: (string | number | null | undefined)[][],
    targetStore: string,
): void {
    const SpreadsheetApp = (
        globalThis as {
            SpreadsheetApp?: {
                getActiveSpreadsheet: () => {
                    getSheetByName: (name: string) => {
                        getLastRow: () => number;
                        getLastColumn: () => number;
                        getRange: (
                            row: number,
                            col: number,
                            numRows: number,
                            numCols: number,
                        ) => {
                            setValues: (values: (string | number)[][]) => void;
                            getValues: () => (string | number)[][];
                            clearContent: () => void;
                        };
                    } | null;
                    insertSheet: (name: string) => {
                        getLastRow: () => number;
                        getLastColumn: () => number;
                        getRange: (
                            row: number,
                            col: number,
                            numRows: number,
                            numCols: number,
                        ) => {
                            setValues: (values: (string | number)[][]) => void;
                            getValues: () => (string | number)[][];
                            clearContent: () => void;
                        };
                    };
                };
                flush: () => void;
            };
        }
    ).SpreadsheetApp;

    if (!SpreadsheetApp) {
        throw new Error('SpreadsheetApp не доступен. Убедитесь, что код запущен в Google Apps Script окружении.');
    }

    const spreadsheet = SpreadsheetApp.getActiveSpreadsheet();
    if (!spreadsheet) {
        throw new Error(
            'Не удалось получить активную таблицу. Убедитесь, что скрипт привязан к Google Sheets таблице.',
        );
    }

    let sheet = spreadsheet.getSheetByName(sheetName);
    if (!sheet) {
        sheet = spreadsheet.insertSheet(sheetName);
    }

    const normalizeForSheet = (v: string | number | null | undefined): string | number => {
        if (v === null || v === undefined) {
            return '';
        }

        if (typeof v === 'number') {
            const str = String(v);
            return str.includes('.') ? str.replace('.', ',') : str;
        }

        const trimmed = v.trim();
        if (/^-?\d+\.\d+$/u.test(trimmed)) {
            return trimmed.replace('.', ',');
        }

        return v;
    };
    const lastCol = headers.length;
    const clearLastCol = Math.max(lastCol, sheet.getLastColumn());
    const dataStartRow = 2;

    if (headers.length > 0) {
        sheet.getRange(1, 1, 1, headers.length).setValues([headers]);
    }

    const STORE_COL = 1; // "Магазин"
    const normalizedRows = rows
        .map((row) => row.map((v) => normalizeForSheet(v)) as (string | number)[])
        .filter((row) => !isSheetRowWithoutStore(row, STORE_COL));
    const existingLastRow = sheet.getLastRow();
    let existingRows: (string | number)[][] = [];

    if (existingLastRow >= dataStartRow) {
        const numExisting = existingLastRow - dataStartRow + 1;
        existingRows = sheet.getRange(dataStartRow, 1, numExisting, lastCol).getValues() as (string | number)[][];
    }

    const filteredExisting = existingRows.filter((row) => {
        if (isSheetRowFullyEmpty(row)) {
            return false;
        }
        if (isSheetRowWithoutStore(row, STORE_COL)) {
            return false;
        }
        const storeCell = String(row[STORE_COL - 1] ?? '').trim();
        return storeCell !== targetStore;
    });

    const combined = [...filteredExisting, ...normalizedRows];

    if (existingLastRow >= dataStartRow) {
        const numExisting = existingLastRow - dataStartRow + 1;
        sheet.getRange(dataStartRow, 1, numExisting, clearLastCol).clearContent();
    }

    if (combined.length > 0) {
        sheet.getRange(dataStartRow, 1, combined.length, lastCol).setValues(combined);
    }

    SpreadsheetApp.flush();

    const Logger = (globalThis as { Logger?: { log: (message: string) => void } }).Logger;
    if (Logger) {
        Logger.log('✅ Данные записаны в лист: ' + sheetName);
    }
}

/**
 * Проверяет, что строка листа полностью пустая (все ячейки — пустая строка или whitespace, чисел нет).
 * Числа (включая 0) считаются значением → строка не пустая.
 */
function isSheetRowFullyEmpty(row: (string | number)[]): boolean {
    return row.every((cell) => {
        if (typeof cell === 'number') {
            return false;
        }
        return String(cell ?? '').trim() === '';
    });
}

/**
 * В отчётных листах валидная строка всегда начинается с "Магазин".
 * Строки без магазина считаем мусором листа и не переносим перед новой выгрузкой.
 */
function isSheetRowWithoutStore(row: (string | number)[], storeCol: number): boolean {
    return String(row[storeCol - 1] ?? '').trim() === '';
}

/**
 * Обертки для удобного вызова из Google Apps Script
 * Примеры обёрток под конкретные магазины
 * (запускать их удобнее из меню IDE Apps Script).
 */
export function runPovarStocks(): Promise<void> {
    return wbStocksByStore(WBStoreIdentifier.POVAR_NA_RAYONE);
}

export function runLeeshopStocks(): Promise<void> {
    return wbStocksByStore(WBStoreIdentifier.LEESHOP);
}
