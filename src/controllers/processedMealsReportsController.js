import { retailPoolPromise, sql } from "../config/db.js";
import processedMealsManufacturingCostController from "./processedMealsManufacturingCostController.js";
import XlsxPopulate from "xlsx-populate";

const CATEGORIES = [
  "الإسكندرية",
  "القاهرة",
  "المنصورة",
  "الساحل الشمالي",
  "الغردقة",
  "الجيزة",
  "أسيوط",
];

const toNumber = (value, fallback = 0) => {
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
};
const toText = (value) => String(value ?? "").trim();
const formatDate = (value) => {
  if (!value) return "";
  if (typeof value === "string") return value.slice(0, 10);
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "" : date.toISOString().slice(0, 10);
};
const today = () => {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
};

const captureJson = () => {
  let payload;
  const response = {
    status() { return this; },
    json(value) { payload = value; return this; },
  };
  return { response, get: () => payload };
};

const getQuantityKg = (quantity, unit) => {
  const value = toNumber(quantity);
  if (unit === "جرام" || String(unit).toUpperCase() === "G") return value / 1000;
  if (unit === "كيلو" || String(unit).toUpperCase() === "KG") return value;
  return 0;
};

const unitBaseValue = (value, unit, type) => {
  const number = toNumber(value);
  if (number <= 0) return 0;
  if (type === "weight") return unit === "كيلو" || String(unit).toUpperCase() === "KG" ? number * 1000 : number;
  if (type === "volume") return unit === "لتر" || String(unit).toUpperCase() === "L" ? number * 1000 : number;
  return number;
};

const getExchangeByDate = (exchanges, date) =>
  (Array.isArray(exchanges) ? exchanges : [])
    .filter((item) => item.date && item.date <= date)
    .sort((a, b) => String(b.date).localeCompare(String(a.date)))[0] || null;

const activePeriod = (supplier, date) =>
  (supplier?.periods || [])
    .filter((period) => period.startDate && period.startDate <= date && (!period.endDate || period.endDate >= date))
    .sort((a, b) => String(b.startDate).localeCompare(String(a.startDate)))[0] || null;

const getPoultryPrice = ({ ingredient, shared, date }) => {
  const productKey = ingredient.itemean
    ? `itemean:${toText(ingredient.itemean)}`
    : ingredient.barcode
      ? `barcode:${toText(ingredient.barcode)}`
      : "";
  if (!productKey) return { price: null, reason: "لا يوجد Itemean أو Barcode لربط معامل الدواجن" };

  const exchange = getExchangeByDate(shared.exchanges, date);
  if (!exchange) return { price: null, reason: "لا توجد بورصة سارية في التاريخ المحدد" };

  const poultryType = String(ingredient.exchangeType || "").toUpperCase() === "BALADI" || /بلدي/.test(ingredient.name || "")
    ? "baladi"
    : "white";
  const suppliers = shared.supplierFactors?.suppliers || [];
  const stockPrices = shared.supplierFactors?.stockPrices || [];
  const candidates = [];

  for (const supplier of suppliers) {
    const period = activePeriod(supplier, date);
    if (!period) continue;
    const supplierId = String(supplier.id ?? supplier.supplierId ?? "");
    const stock = stockPrices
      .filter((row) => String(row.supplierId) === supplierId && row.productId === productKey && String(row.exchangeId) === String(exchange.id) && row.type === poultryType)
      .sort((a, b) => String(b.effectiveDate).localeCompare(String(a.effectiveDate)))[0];

    const exchangePrice = stock?.exchangePrice ?? exchange.supplierPrices?.[supplierId]?.[poultryType] ?? (poultryType === "baladi" ? exchange.baladiPrice : exchange.whitePrice);
    if (!(toNumber(exchangePrice) > 0)) continue;

    const factors = [period.productFactors?.[productKey], ...Object.values(period.overrides?.[productKey] || {})]
      .map(Number).filter((value) => Number.isFinite(value) && value > 0);
    const fallbackFactor = factors.length ? Math.max(...factors) : null;
    const factor = stock?.highestFactor ?? fallbackFactor;
    if (!Number.isFinite(Number(factor)) || Number(factor) <= 0) continue;

    // Matches the manufacturing screen: (supplier exchange price + active period amount) * highest factor.
    const additionalAmount = Number(period.additionalAmount ?? 0);
    const additional = Number.isFinite(additionalAmount) ? additionalAmount : 0;
    const price = (toNumber(exchangePrice) + additional) * Number(factor);
    if (price > 0) candidates.push({ price, factor });
  }

  candidates.sort((a, b) => b.factor - a.factor || b.price - a.price);
  return candidates.length ? { price: candidates[0].price, reason: null } : { price: null, reason: "لا يوجد مورد لديه سعر بورصة ومعامل ساري" };
};

const ingredientCost = (ingredient, currentMaterialPrice, shared, date) => {
  const quantity = toNumber(ingredient.quantity);
  if (!(quantity > 0)) return { cost: null, quantityKg: 0, reason: "كمية المكون غير صالحة" };

  const isPoultry = Boolean(ingredient.isPoultry) || String(ingredient.productCategory).toUpperCase() === "POULTRY";
  if (isPoultry) {
    const poultry = getPoultryPrice({ ingredient, shared, date });
    if (poultry.price === null) return { cost: null, quantityKg: 0, reason: poultry.reason };
    if (!["جرام", "كيلو", "G", "KG"].includes(String(ingredient.unit))) return { cost: null, quantityKg: 0, reason: "وحدة الدواجن غير مدعومة" };
    const quantityKg = getQuantityKg(quantity, ingredient.unit);
    return { cost: quantityKg * poultry.price, quantityKg, reason: null };
  }

  const price = toNumber(currentMaterialPrice);
  if (!(price > 0)) return { cost: null, quantityKg: 0, reason: "لا يوجد سعر تكلفة حالي للخامة في Retail" };

  const type = String(ingredient.calculationType || "weight").toLowerCase();
  if (type === "weight" || type === "volume") {
    const measure = type === "volume" ? "volume" : "weight";
    const packageAmount = unitBaseValue(ingredient.packageSize, ingredient.packageUnit, measure);
    const usedAmount = unitBaseValue(quantity, ingredient.unit, measure);
    if (!(packageAmount > 0) || !(usedAmount > 0)) return { cost: null, quantityKg: 0, reason: "بيانات حجم أو وزن العبوة غير مكتملة" };
    return { cost: (price / packageAmount) * usedAmount, quantityKg: type === "weight" ? getQuantityKg(quantity, ingredient.unit) : 0, reason: null };
  }

  if (type === "piece") {
    const packagePieces = toNumber(ingredient.packagePieces);
    if (!(packagePieces > 0)) return { cost: null, quantityKg: 0, reason: "عدد القطع في العبوة غير صالح" };
    if (String(ingredient.pieceMode || "weight") === "count") {
      return { cost: (price / packagePieces) * quantity, quantityKg: 0, reason: null };
    }
    const pieceWeight = unitBaseValue(ingredient.pieceWeight, ingredient.pieceWeightUnit, "weight");
    const usedWeight = unitBaseValue(quantity, ingredient.unit, "weight");
    const packageWeight = packagePieces * pieceWeight;
    if (!(packageWeight > 0) || !(usedWeight > 0)) return { cost: null, quantityKg: 0, reason: "بيانات وزن القطعة غير مكتملة" };
    return { cost: (price / packageWeight) * usedWeight, quantityKg: 0, reason: null };
  }

  return { cost: null, quantityKg: 0, reason: "طريقة حساب المكون غير معروفة" };
};

const loadCurrentMaterialPrices = async (pool, ingredients) => {
  const itemeans = [...new Set(ingredients.map((item) => toText(item.itemean)).filter(Boolean))];
  if (!itemeans.length) return new Map();
  const request = pool.request();
  const names = itemeans.map((value, index) => {
    request.input(`itemean${index}`, sql.VarChar(50), value);
    return `@itemean${index}`;
  });
  const result = await request.query(`
    SELECT iu.itemean, iu.barcode, iu.costprice, iu.unit
    FROM dbo.sys_item_units iu
    WHERE iu.itemean IN (${names.join(",")})
    ORDER BY iu.itemean, iu.unit
  `);
  const map = new Map();
  for (const row of result.recordset || []) {
    const key = toText(row.itemean);
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(row);
  }
  return map;
};

const resolveMaterialPrice = (ingredient, priceRows) => {
  const rows = priceRows.get(toText(ingredient.itemean)) || [];
  const exactBarcode = rows.find((row) => toText(row.barcode) === toText(ingredient.barcode));
  const selected = exactBarcode || rows[0];
  return selected ? toNumber(selected.costprice) : null;
};

const calculateProduct = (product, shared, priceMap, date) => {
  const missing = [];
  let rawTotalCost = 0;
  let totalQuantityKg = 0;

  for (const ingredient of product.ingredients || []) {
    const isPoultry = Boolean(ingredient.isPoultry) || String(ingredient.productCategory).toUpperCase() === "POULTRY";
    const price = isPoultry ? null : resolveMaterialPrice(ingredient, priceMap);
    const result = ingredientCost(ingredient, price, shared, date);
    if (result.cost === null || !Number.isFinite(result.cost)) {
      missing.push({ name: ingredient.name, reason: result.reason || "تعذر حساب التكلفة" });
      continue;
    }
    rawTotalCost += result.cost;
    totalQuantityKg += result.quantityKg;
  }

  const packagingCostPerKg = Math.max(0, toNumber(product.packagingCostPerKg));
  const newCost = missing.length || !(totalQuantityKg > 0)
    ? null
    : rawTotalCost / totalQuantityKg + packagingCostPerKg;

  return {
    newCost,
    rawTotalCost,
    totalQuantityKg,
    packagingCostPerKg,
    missingIngredients: missing,
  };
};

class processedMealsManagementReportsController {
  static async getReport(req, res) {
    try {
      const date = /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.date || "")) ? String(req.query.date) : today();
      const pool = await retailPoolPromise;

      const sharedCapture = captureJson();
      await processedMealsManufacturingCostController.getSharedData(req, sharedCapture.response);
      const sharedResponse = sharedCapture.get();
      if (!sharedResponse?.success) throw new Error(sharedResponse?.message || "تعذر تحميل بيانات الموردين والبورصة");
      const shared = sharedResponse.data || {};

      const productsCapture = captureJson();
      await processedMealsManufacturingCostController.getManufacturedProducts(req, productsCapture.response);
      const productsResponse = productsCapture.get();
      if (!productsResponse?.success) throw new Error(productsResponse?.message || "تعذر تحميل منتجات الالمنتجات المصنعه");
      const products = Array.isArray(productsResponse.products) ? productsResponse.products : [];

      const allIngredients = products.flatMap((product) => product.ingredients || []);
      const priceMap = await loadCurrentMaterialPrices(pool, allIngredients);

      // Read the persisted previous cost directly so NULL is not converted to zero
      // by the existing manufacturing controller's response formatter.
      const productIds = products.map((product) => Number(product.id)).filter((id) => Number.isInteger(id) && id > 0);
      const previousCosts = new Map();
      if (productIds.length) {
        const previousRequest = pool.request();
        const previousParams = productIds.map((id, index) => {
          previousRequest.input(`productId${index}`, sql.BigInt, id);
          return `@productId${index}`;
        });
        const previousResult = await previousRequest.query(`
          ;WITH RankedCosts AS (
            SELECT
              ProductId,
              UnitCost,
              ROW_NUMBER() OVER (
                PARTITION BY ProductId
                ORDER BY EffectiveDate DESC, Id DESC
              ) AS rowNumber
            FROM dbo.ProductCurrentCosts
            WHERE ProductId IN (${previousParams.join(",")})
          )
          SELECT ProductId AS productId, UnitCost AS unitCost
          FROM RankedCosts
          WHERE rowNumber = 1
        `);
        for (const row of previousResult.recordset || []) {
          previousCosts.set(String(row.productId), row.unitCost === null ? null : toNumber(row.unitCost));
        }
      }

      const marginResult = await pool.request().input("AsOfDate", sql.Date, date).query(`
        SELECT ProductId AS productId, SellingCategory AS sellingCategory, ProfitMargin AS profitMargin
        FROM dbo.ProductProfitMargins
        WHERE StartDate <= @AsOfDate AND (EndDate IS NULL OR EndDate >= @AsOfDate)
          AND EXISTS (
            SELECT 1 FROM dbo.ProductRecipes r
            WHERE r.ProductId = ProductProfitMargins.ProductId
              AND LOWER(LTRIM(RTRIM(ISNULL(r.ManufacturingType, '')))) = 'pizza'
          )
      `);
      const margins = new Map();
      for (const row of marginResult.recordset || []) {
        const id = String(row.productId);
        if (!margins.has(id)) margins.set(id, {});
        margins.get(id)[row.sellingCategory] = toNumber(row.profitMargin);
      }

      const reportProducts = products.map((product) => {
        const previousCost = previousCosts.has(String(product.id))
          ? previousCosts.get(String(product.id))
          : null;
        const calculated = calculateProduct(product, shared, priceMap, date);
        const increasePercent = previousCost !== null && previousCost > 0 && calculated.newCost !== null
          ? ((calculated.newCost - previousCost) / previousCost) * 100
          : null;
        const categoryMargins = margins.get(String(product.id)) || {};
        const currentSellingPrices = {};
        for (const category of CATEGORIES) {
          const margin = categoryMargins[category] ?? 0;
          currentSellingPrices[category] = previousCost === null ? null : Math.round(previousCost * (1 + margin / 100));
        }
        return {
          id: product.id,
          name: product.name,
          productCode: product.productCode,
          barcode: product.barcode,
          itemean: product.itemean,
          previousCost,
          newCost: calculated.newCost,
          increasePercent,
          currentSellingPrices,
          packagingCostPerKg: calculated.packagingCostPerKg,
          missingIngredients: calculated.missingIngredients,
          ingredientCount: (product.ingredients || []).length,
          costDate: product.costDate || null,
        };
      });

      return res.json({ success: true, date, categories: CATEGORIES, thresholdDefault: 10, count: reportProducts.length, products: reportProducts });
    } catch (error) {
      console.error("processedMeals reports error:", error);
      return res.status(500).json({ success: false, message: "حدث خطأ أثناء تجهيز تقرير تكاليف الالمنتجات المصنعه", ...(process.env.NODE_ENV !== "production" ? { error: error.message } : {}) });
    }
  }

  static async exportExcel(req, res) {
    try {
      // نعيد استخدام نفس حسابات التقرير دون تنفيذ أي عمليات كتابة على قاعدة البيانات.
      let reportPayload;

      const captureResponse = {
        status() {
          return this;
        },
        json(value) {
          reportPayload = value;
          return this;
        },
      };

      await processedMealsManagementReportsController.getReport(req, captureResponse);

      if (!reportPayload?.success) {
        return res.status(500).json({
          success: false,
          message: reportPayload?.message || "تعذر تجهيز بيانات تقرير Excel",
        });
      }

      const { date, categories, products } = reportPayload;
      const thresholdValue = Number(req.query.threshold);
      const threshold = Number.isFinite(thresholdValue) && thresholdValue >= 0
        ? thresholdValue
        : 10;

      let proposedPrices = {};
      try {
        proposedPrices = JSON.parse(String(req.query.proposed || "{}"));
        if (!proposedPrices || typeof proposedPrices !== "object" || Array.isArray(proposedPrices)) {
          proposedPrices = {};
        }
      } catch {
        proposedPrices = {};
      }

      const workbook = await XlsxPopulate.fromBlankAsync();
      const sheet = workbook.sheet(0);
      sheet.name("تقرير تكاليف الالمنتجات المصنعه");

      const headers = [
        "اسم المنتج",
        "كود المنتج",
        "الباركود",
        "الكارتة (Itemean)",
        "التكلفة السابقة / كجم",
        ...categories.map((category) => `سعر البيع الحالي - ${category}`),
        "التكلفة الجديدة / كجم",
        "نسبة الزيادة %",
        "سعر البيع الجديد المقترح",
      ];

      const lastColumn = headers.length;
      const columnName = (number) => {
        let result = "";
        while (number > 0) {
          const remainder = (number - 1) % 26;
          result = String.fromCharCode(65 + remainder) + result;
          number = Math.floor((number - 1) / 26);
        }
        return result;
      };
      const lastColumnName = columnName(lastColumn);

      // العنوان الرئيسي.
      sheet.range(`A1:${lastColumnName}1`).merged(true);
      sheet.cell("A1").value("تقرير تكاليف منتجات الالمنتجات المصنعه");
      sheet.cell("A1").style({
        bold: true,
        fontSize: 18,
        fontColor: "FFFFFF",
        fill: "17365D",
        horizontalAlignment: "center",
        verticalAlignment: "center",
      });
      sheet.row(1).height(34);

      // بيانات التقرير.
      sheet.range(`A2:${lastColumnName}2`).merged(true);
      sheet.cell("A2").value(
        `تاريخ إعادة الحساب: ${date}     |     حد الزيادة: ${threshold}%     |     عدد المنتجات: ${products.length}`
      );
      sheet.cell("A2").style({
        bold: true,
        fontSize: 11,
        fontColor: "17365D",
        fill: "DCE6F1",
        horizontalAlignment: "center",
        verticalAlignment: "center",
      });
      sheet.row(2).height(25);

      // صف توضيحي للألوان.
      sheet.range(`A3:${lastColumnName}3`).merged(true);
      sheet.cell("A3").value(
        "الأخضر: التكلفة الجديدة أقل من أو تساوي السابقة | الأصفر: زيادة أقل من الحد | الأحمر: زيادة تساوي الحد أو تتجاوزه"
      );
      sheet.cell("A3").style({
        fontSize: 10,
        italic: true,
        fontColor: "404040",
        fill: "F2F2F2",
        horizontalAlignment: "center",
        verticalAlignment: "center",
      });
      sheet.row(3).height(23);

      // رؤوس الأعمدة.
      headers.forEach((header, index) => {
        sheet.cell(4, index + 1).value(header);
      });

      sheet.range(`A4:${lastColumnName}4`).style({
        bold: true,
        fontSize: 10,
        fontColor: "FFFFFF",
        fill: "24476B",
        horizontalAlignment: "center",
        verticalAlignment: "center",
        wrapText: true,
        border: {
          top: { style: "thin", color: "17365D" },
          bottom: { style: "thin", color: "17365D" },
          left: { style: "thin", color: "17365D" },
          right: { style: "thin", color: "17365D" },
        },
      });
      sheet.row(4).height(42);

      // بيانات المنتجات.
      products.forEach((product, index) => {
        const rowNumber = index + 5;
        const values = [
          product.name || "",
          product.productCode || "",
          product.barcode || "",
          product.itemean || "",
          product.previousCost,
          ...categories.map((category) => product.currentSellingPrices?.[category] ?? null),
          product.newCost,
          product.increasePercent,
          proposedPrices[product.id] === "" || proposedPrices[product.id] === undefined
            ? null
            : Number(proposedPrices[product.id]),
        ];

        values.forEach((value, columnIndex) => {
          sheet.cell(rowNumber, columnIndex + 1).value(
            value === null || value === undefined || (typeof value === "number" && !Number.isFinite(value))
              ? null
              : value
          );
        });

        const previousCost = Number(product.previousCost);
        const newCost = Number(product.newCost);
        const hasCosts =
          product.previousCost !== null &&
          product.previousCost !== undefined &&
          product.newCost !== null &&
          product.newCost !== undefined &&
          Number.isFinite(previousCost) &&
          Number.isFinite(newCost);

        let fill = "F2F2F2";
        if (hasCosts) {
          const roundedPrevious = Math.round((previousCost + Number.EPSILON) * 100) / 100;
          const roundedNew = Math.round((newCost + Number.EPSILON) * 100) / 100;

          if (roundedNew <= roundedPrevious) {
            fill = "E2F0D9";
          } else if (
            product.increasePercent !== null &&
            product.increasePercent !== undefined &&
            Number.isFinite(Number(product.increasePercent))
          ) {
            fill = Number(product.increasePercent) < threshold
              ? "FFF2CC"
              : "FCE4D6";
          }
        }

        sheet.range(`A${rowNumber}:${lastColumnName}${rowNumber}`).style({
          fill,
          fontSize: 10,
          verticalAlignment: "center",
          border: {
            top: { style: "hair", color: "D9E2F3" },
            bottom: { style: "hair", color: "D9E2F3" },
            left: { style: "hair", color: "D9E2F3" },
            right: { style: "hair", color: "D9E2F3" },
          },
        });

        sheet.row(rowNumber).height(23);
      });

      // تنسيق أعمدة المبالغ والنسب.
      const firstMoneyColumn = 5;
      const lastMoneyColumn = 5 + categories.length + 1;

      for (let column = firstMoneyColumn; column <= lastMoneyColumn; column++) {
        sheet.column(column).style({
          numberFormat: '#,##0.00;[Red]-#,##0.00;–',
          horizontalAlignment: "center",
        });
      }

      const increaseColumn = 5 + categories.length + 2;
      sheet.column(increaseColumn).style({
        numberFormat: '0.00%;[Red]-0.00%;–',
        horizontalAlignment: "center",
      });

      // نسبة الزيادة مخزنة بالفعل كنسبة مئوية رقمية مثل 12.5، وليست 0.125.
      // لذلك نعرضها كرقم مع علامة % دون ضربها في 100.
      for (let row = 5; row < products.length + 5; row++) {
        const cell = sheet.cell(row, increaseColumn);
        const value = cell.value();
        if (typeof value === "number") {
          cell.value(value / 100);
        }
      }

      sheet.column("A").width(32);
      sheet.column("B").width(15);
      sheet.column("C").width(20);
      sheet.column("D").width(20);

      for (let column = 5; column <= lastColumn; column++) {
        sheet.column(column).width(19);
      }

      sheet.column(lastColumn).width(25);
      sheet.freezePanes(4, 1);

      const buffer = await workbook.outputAsync();

      res.setHeader(
        "Content-Type",
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
      );
      res.setHeader(
        "Content-Disposition",
        `attachment; filename="processedMeals-Cost-Report-${date}.xlsx"`
      );
      res.setHeader("Content-Length", buffer.byteLength);

      return res.send(buffer);
    } catch (error) {
      console.error("processedMeals reports Excel export error:", error);
      return res.status(500).json({
        success: false,
        message: "حدث خطأ أثناء تصدير تقرير تكاليف الالمنتجات المصنعه إلى Excel",
        ...(process.env.NODE_ENV !== "production"
          ? { error: error.message }
          : {}),
      });
    }
  }

}

export default processedMealsManagementReportsController;
