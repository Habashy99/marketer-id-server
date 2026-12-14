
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

const today = () => {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
};

const captureJson = () => {
  let payload;
  const response = {
    status() {
      return this;
    },
    json(value) {
      payload = value;
      return this;
    },
  };
  return { response, get: () => payload };
};

const getQuantityKg = (quantity, unit) => {
  const value = toNumber(quantity);
  const normalizedUnit = toText(unit).toUpperCase();

  if (normalizedUnit === "جرام" || normalizedUnit === "G") {
    return value / 1000;
  }

  if (normalizedUnit === "كيلو" || normalizedUnit === "KG") {
    return value;
  }

  return 0;
};

const unitBaseValue = (value, unit, type) => {
  const number = toNumber(value);
  if (number <= 0) return 0;

  const normalizedUnit = toText(unit).toUpperCase();

  if (type === "weight") {
    return normalizedUnit === "كيلو" || normalizedUnit === "KG"
      ? number * 1000
      : number;
  }

  if (type === "volume") {
    return normalizedUnit === "لتر" || normalizedUnit === "L"
      ? number * 1000
      : number;
  }

  return number;
};

// حساب تكلفة المكون طبقًا لنوع الحساب ووحدة القياس.
const ingredientCost = (ingredient, currentMaterialPrice) => {
  const quantity = toNumber(ingredient.quantity);

  if (!(quantity > 0)) {
    return {
      cost: null,
      quantityKg: 0,
      reason: "كمية المكون غير صالحة",
    };
  }

  if (
    currentMaterialPrice === null ||
    currentMaterialPrice === undefined
  ) {
    return {
      cost: null,
      quantityKg: 0,
      reason: "سعر الخامة غير متاح حسب نوع السعر المحدد في الوصفة",
    };
  }

  const price = Number(currentMaterialPrice);

  if (!Number.isFinite(price) || price <= 0) {
    return {
      cost: null,
      quantityKg: 0,
      reason: "سعر الخامة الحالي غير صالح",
    };
  }

  const type = String(
    ingredient.calculationType || "weight",
  ).toLowerCase();

  if (type === "weight" || type === "volume") {
    const measure = type === "volume" ? "volume" : "weight";

    const packageAmount = unitBaseValue(
      ingredient.packageSize,
      ingredient.packageUnit,
      measure,
    );

    const usedAmount = unitBaseValue(
      quantity,
      ingredient.unit,
      measure,
    );

    if (!(packageAmount > 0) || !(usedAmount > 0)) {
      return {
        cost: null,
        quantityKg: 0,
        reason: "بيانات حجم أو وزن العبوة غير مكتملة",
      };
    }

    return {
      cost: (price / packageAmount) * usedAmount,
      quantityKg:
        type === "weight"
          ? getQuantityKg(quantity, ingredient.unit)
          : 0,
      reason: null,
    };
  }

  if (type === "piece") {
    const packagePieces = toNumber(ingredient.packagePieces);

    if (!(packagePieces > 0)) {
      return {
        cost: null,
        quantityKg: 0,
        reason: "عدد القطع في العبوة غير صالح",
      };
    }

    if (String(ingredient.pieceMode || "weight") === "count") {
      return {
        cost: (price / packagePieces) * quantity,
        quantityKg: 0,
        reason: null,
      };
    }

    const pieceWeight = unitBaseValue(
      ingredient.pieceWeight,
      ingredient.pieceWeightUnit,
      "weight",
    );

    const usedWeight = unitBaseValue(
      quantity,
      ingredient.unit,
      "weight",
    );

    const packageWeight = packagePieces * pieceWeight;

    if (!(packageWeight > 0) || !(usedWeight > 0)) {
      return {
        cost: null,
        quantityKg: 0,
        reason: "بيانات وزن القطعة غير مكتملة",
      };
    }

    return {
      cost: (price / packageWeight) * usedWeight,
      quantityKg: 0,
      reason: null,
    };
  }

  return {
    cost: null,
    quantityKg: 0,
    reason: "طريقة حساب المكون غير معروفة",
  };
};

// تحميل أسعار الخامات بالباركود مباشرة، دون استخدام Itemean.
const loadCurrentMaterialPrices = async (pool, ingredients) => {
  const barcodes = [
    ...new Set(
      ingredients
        .map((item) => toText(item.barcode))
        .filter(Boolean),
    ),
  ];

  if (!barcodes.length) return new Map();

  const request = pool.request();

  const barcodeParams = barcodes.map((barcode, index) => {
    request.input(`barcode${index}`, sql.VarChar(50), barcode);
    return `@barcode${index}`;
  });

  const result = await request.query(`
    SELECT
      LTRIM(RTRIM(iu.barcode)) AS barcode,
      iu.costprice,
      iu.retailprice,
      iu.unit
    FROM dbo.sys_item_units iu
    WHERE LTRIM(RTRIM(iu.barcode)) IN (${barcodeParams.join(",")})
    ORDER BY LTRIM(RTRIM(iu.barcode)), iu.unit
  `);

  const map = new Map();

  for (const row of result.recordset || []) {
    const barcode = toText(row.barcode);

    if (!barcode) continue;

    if (!map.has(barcode)) {
      map.set(barcode, []);
    }

    map.get(barcode).push(row);
  }

  return map;
};

// sale = retailprice، cost = costprice.
const resolveMaterialPrice = (ingredient, priceRows) => {
  const barcode = toText(ingredient.barcode);

  if (!barcode) return null;

  const priceType = toText(ingredient.priceType).toLowerCase();

  if (!["sale", "cost"].includes(priceType)) {
    return null;
  }

  const matchingRows = priceRows.get(barcode) || [];

  if (!matchingRows.length) {
    return null;
  }

  const priceField =
    priceType === "sale" ? "retailprice" : "costprice";

  const validPrices = matchingRows
    .map((row) => Number(row[priceField]))
    .filter(
      (price) => Number.isFinite(price) && price > 0,
    );

  if (!validPrices.length) {
    return null;
  }

  const distinctPrices = [...new Set(validPrices)];

  // لو نفس الباركود له أسعار مختلفة، لا نختار سعرًا عشوائيًا.
  if (distinctPrices.length > 1) {
    return null;
  }

  return distinctPrices[0];
};

// حساب التكلفة:
// الخامات + التعبئة الثابتة مرة واحدة + الخدمة الثابتة مرة واحدة.
// الضريبة مستبعدة.
const calculateProduct = (product, priceMap) => {
  const missing = [];

  let rawTotalCost = 0;
  let totalQuantityKg = 0;

  for (const ingredient of product.ingredients || []) {
    const price = resolveMaterialPrice(ingredient, priceMap);

    let priceReason = null;

    if (price === null) {
      const priceType = toText(
        ingredient.priceType,
      ).toLowerCase();

      priceReason = !["sale", "cost"].includes(priceType)
        ? "نوع السعر غير محدد في الوصفة (PriceType)"
        : !toText(ingredient.barcode)
          ? "باركود المكون غير موجود في بيانات الوصفة"
          : priceType === "sale"
            ? "سعر البيع الحالي غير متاح أو غير محدد بوضوح في Retail لهذا الباركود"
            : "سعر التكلفة الحالي غير متاح أو غير محدد بوضوح في Retail لهذا الباركود";
    }

    const result = ingredientCost(ingredient, price);

    if (
      result.cost === null ||
      !Number.isFinite(result.cost)
    ) {
      missing.push({
        name: ingredient.name,
        reason:
          priceReason ||
          result.reason ||
          "تعذر حساب التكلفة",
      });

      continue;
    }

    rawTotalCost += result.cost;
    totalQuantityKg += result.quantityKg;
  }

  // التعبئة مبلغ ثابت يضاف مرة واحدة.
  const packagingCostPerKg = Math.max(
    0,
    toNumber(product.packagingCostPerKg),
  );

  // الخدمة مبلغ ثابت يضاف مرة واحدة.
  const serviceAmount = Math.max(
    0,
    toNumber(product.serviceAmount),
  );

  // الضريبة غير داخلة في التكلفة.
  const newCost = missing.length
    ? null
    : rawTotalCost + packagingCostPerKg + serviceAmount;

  return {
    newCost,
    rawTotalCost,
    totalQuantityKg,
    packagingCostPerKg,
    serviceAmount,
    missingIngredients: missing,
  };
};

class processedMealsManagementReportsController {
  static async getReport(req, res) {
    try {
      const date =
        /^\d{4}-\d{2}-\d{2}$/.test(
          String(req.query.date || ""),
        )
          ? String(req.query.date)
          : today();

      const pool = await retailPoolPromise;

      const productsCapture = captureJson();

      await processedMealsManufacturingCostController.getManufacturedProductsForReport(
        req,
        productsCapture.response,
      );

      const productsResponse = productsCapture.get();

      if (!productsResponse?.success) {
        throw new Error(
          productsResponse?.message ||
            "تعذر تحميل منتجات الوجبات المصنعة",
        );
      }

      const products = Array.isArray(productsResponse.products)
        ? productsResponse.products
        : [];

      const allIngredients = products.flatMap(
        (product) => product.ingredients || [],
      );

      const priceMap = await loadCurrentMaterialPrices(
        pool,
        allIngredients,
      );

      const productIds = products
        .map((product) => Number(product.id))
        .filter(
          (id) => Number.isInteger(id) && id > 0,
        );

      const previousCosts = new Map();

      if (productIds.length) {
        const previousRequest = pool.request();

        const previousParams = productIds.map(
          (id, index) => {
            previousRequest.input(
              `productId${index}`,
              sql.BigInt,
              id,
            );

            return `@productId${index}`;
          },
        );

        // قراءة إجمالي تكلفة الدفعة السابقة، وليس تكلفة الكيلو.
        const previousResult = await previousRequest.query(`
          ;WITH RankedCosts AS (
            SELECT
              ProductId,
              TotalCost,
              ROW_NUMBER() OVER (
                PARTITION BY ProductId
                ORDER BY EffectiveDate DESC, Id DESC
              ) AS rowNumber
            FROM dbo.ProductCurrentCosts
            WHERE ProductId IN (${previousParams.join(",")})
          )
          SELECT
            ProductId AS productId,
            TotalCost AS totalCost
          FROM RankedCosts
          WHERE rowNumber = 1
        `);

        for (const row of previousResult.recordset || []) {
          previousCosts.set(
            String(row.productId),
            row.totalCost === null
              ? null
              : toNumber(row.totalCost),
          );
        }
      }

      const marginResult = await pool
        .request()
        .input("AsOfDate", sql.Date, date)
        .query(`
          SELECT
            ProductId AS productId,
            SellingCategory AS sellingCategory,
            ProfitMargin AS profitMargin
          FROM dbo.ProductProfitMargins
          WHERE StartDate <= @AsOfDate
            AND (EndDate IS NULL OR EndDate >= @AsOfDate)
            AND EXISTS (
              SELECT 1
              FROM dbo.ProductRecipes r
              WHERE r.ProductId = ProductProfitMargins.ProductId
                AND LOWER(
                  LTRIM(
                    RTRIM(
                      ISNULL(r.ManufacturingType, '')
                    )
                  )
                ) = 'pizza'
            )
        `);

      const margins = new Map();

      for (const row of marginResult.recordset || []) {
        const id = String(row.productId);

        if (!margins.has(id)) {
          margins.set(id, {});
        }

        margins.get(id)[row.sellingCategory] =
          toNumber(row.profitMargin);
      }

      const reportProducts = products.map((product) => {
        const previousCost = previousCosts.has(
          String(product.id),
        )
          ? previousCosts.get(String(product.id))
          : null;

        const calculated = calculateProduct(
          product,
          priceMap,
        );

        const increasePercent =
          previousCost !== null &&
          previousCost > 0 &&
          calculated.newCost !== null
            ? (
                (calculated.newCost - previousCost) /
                previousCost
              ) * 100
            : null;

        const categoryMargins =
          margins.get(String(product.id)) || {};

        const currentSellingPrices = {};

        for (const category of CATEGORIES) {
          const margin =
            categoryMargins[category] ?? 0;

          currentSellingPrices[category] =
            previousCost === null
              ? null
              : Math.round(
                  previousCost * (1 + margin / 100),
                );
        }

        return {
          id: product.id,
          name: product.name,
          productCode: product.productCode,
          barcode: product.barcode,
          itemean: product.itemean,

          // إجمالي تكلفة الدفعة السابقة.
          previousCost,

          // إجمالي تكلفة الدفعة الجديدة.
          newCost: calculated.newCost,

          increasePercent,
          currentSellingPrices,

          packagingCostPerKg:
            calculated.packagingCostPerKg,

          serviceAmount:
            calculated.serviceAmount,

          missingIngredients:
            calculated.missingIngredients,

          ingredientCount:
            (product.ingredients || []).length,

          costDate: product.costDate || null,
        };
      });

      return res.json({
        success: true,
        date,
        categories: CATEGORIES,
        thresholdDefault: 10,
        count: reportProducts.length,
        products: reportProducts,
      });
    } catch (error) {
      console.error(
        "processedMeals reports error:",
        error,
      );

      return res.status(500).json({
        success: false,
        message:
          "حدث خطأ أثناء تجهيز تقرير تكاليف المنتجات المصنعة",

        ...(process.env.NODE_ENV !== "production"
          ? { error: error.message }
          : {}),
      });
    }
  }

  static async exportExcel(req, res) {
    try {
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

      await processedMealsManagementReportsController.getReport(
        req,
        captureResponse,
      );

      if (!reportPayload?.success) {
        return res.status(500).json({
          success: false,
          message:
            reportPayload?.message ||
            "تعذر تجهيز بيانات تقرير Excel",
        });
      }

      const {
        date,
        categories,
        products,
      } = reportPayload;

      const thresholdValue = Number(
        req.query.threshold,
      );

      const threshold =
        Number.isFinite(thresholdValue) &&
        thresholdValue >= 0
          ? thresholdValue
          : 10;

      let proposedPrices = {};

      try {
        proposedPrices = JSON.parse(
          String(req.query.proposed || "{}"),
        );

        if (
          !proposedPrices ||
          typeof proposedPrices !== "object" ||
          Array.isArray(proposedPrices)
        ) {
          proposedPrices = {};
        }
      } catch {
        proposedPrices = {};
      }

      const workbook =
        await XlsxPopulate.fromBlankAsync();

      const sheet = workbook.sheet(0);

      sheet.name("تقرير تكاليف المنتجات المصنعة");

      const headers = [
        "اسم المنتج",
        "كود المنتج",
        "الباركود",
        "الكارتة (Itemean)",
        "إجمالي التكلفة السابقة",
        ...categories.map(
          (category) =>
            `سعر البيع الحالي - ${category}`,
        ),
        "إجمالي التكلفة الجديدة",
        "مبلغ الخدمة",
        "نسبة الزيادة %",
        "سعر البيع الجديد المقترح",
      ];

      const lastColumn = headers.length;

      const columnName = (number) => {
        let result = "";

        while (number > 0) {
          const remainder = (number - 1) % 26;

          result =
            String.fromCharCode(65 + remainder) +
            result;

          number = Math.floor((number - 1) / 26);
        }

        return result;
      };

      const lastColumnName = columnName(lastColumn);

      sheet.range(`A1:${lastColumnName}1`).merged(true);

      sheet.cell("A1").value(
        "تقرير تكاليف المنتجات المصنعة",
      );

      sheet.cell("A1").style({
        bold: true,
        fontSize: 18,
        fontColor: "FFFFFF",
        fill: "17365D",
        horizontalAlignment: "center",
        verticalAlignment: "center",
      });

      sheet.row(1).height(34);

      sheet.range(`A2:${lastColumnName}2`).merged(true);

      sheet.cell("A2").value(
        `تاريخ إعادة الحساب: ${date}     |     حد الزيادة: ${threshold}%     |     عدد المنتجات: ${products.length}`,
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

      sheet.range(`A3:${lastColumnName}3`).merged(true);

      sheet.cell("A3").value(
        "الأخضر: التكلفة الجديدة أقل من أو تساوي السابقة | الأصفر: زيادة أقل من الحد | الأحمر: زيادة تساوي الحد أو تتجاوزه",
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
          top: {
            style: "thin",
            color: "17365D",
          },
          bottom: {
            style: "thin",
            color: "17365D",
          },
          left: {
            style: "thin",
            color: "17365D",
          },
          right: {
            style: "thin",
            color: "17365D",
          },
        },
      });

      sheet.row(4).height(42);

      products.forEach((product, index) => {
        const rowNumber = index + 5;

        const values = [
          product.name || "",
          product.productCode || "",
          product.barcode || "",
          product.itemean || "",
          product.previousCost,

          ...categories.map(
            (category) =>
              product.currentSellingPrices?.[category] ??
              null,
          ),

          product.newCost,
          product.serviceAmount,
          product.increasePercent,

          proposedPrices[product.id] === "" ||
          proposedPrices[product.id] === undefined
            ? null
            : Number(proposedPrices[product.id]),
        ];

        values.forEach((value, columnIndex) => {
          sheet
            .cell(rowNumber, columnIndex + 1)
            .value(
              value === null ||
              value === undefined ||
              (
                typeof value === "number" &&
                !Number.isFinite(value)
              )
                ? null
                : value,
            );
        });

        const previousCost = Number(
          product.previousCost,
        );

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
          const roundedPrevious =
            Math.round(
              (previousCost + Number.EPSILON) * 100,
            ) / 100;

          const roundedNew =
            Math.round(
              (newCost + Number.EPSILON) * 100,
            ) / 100;

          if (roundedNew <= roundedPrevious) {
            fill = "E2F0D9";
          } else if (
            product.increasePercent !== null &&
            product.increasePercent !== undefined &&
            Number.isFinite(
              Number(product.increasePercent),
            )
          ) {
            fill =
              Number(product.increasePercent) < threshold
                ? "FFF2CC"
                : "FCE4D6";
          }
        }

        sheet
          .range(
            `A${rowNumber}:${lastColumnName}${rowNumber}`,
          )
          .style({
            fill,
            fontSize: 10,
            verticalAlignment: "center",
            border: {
              top: {
                style: "hair",
                color: "D9E2F3",
              },
              bottom: {
                style: "hair",
                color: "D9E2F3",
              },
              left: {
                style: "hair",
                color: "D9E2F3",
              },
              right: {
                style: "hair",
                color: "D9E2F3",
              },
            },
          });

        sheet.row(rowNumber).height(23);
      });

      // أعمدة المبالغ:
      // السابقة + أسعار البيع + الجديدة + الخدمة.
      const firstMoneyColumn = 5;

      const lastMoneyColumn =
        5 + categories.length + 2;

      for (
        let column = firstMoneyColumn;
        column <= lastMoneyColumn;
        column++
      ) {
        sheet.column(column).style({
          numberFormat: "#,##0.00;[Red]-#,##0.00;–",
          horizontalAlignment: "center",
        });
      }

      // عمود نسبة الزيادة.
      const increaseColumn =
        5 + categories.length + 3;

      sheet.column(increaseColumn).style({
        numberFormat: "0.00%;[Red]-0.00%;–",
        horizontalAlignment: "center",
      });

      // القيمة الأصلية 12.5 تعني 12.5%.
      // نحولها إلى 0.125 لعرض Excel.
      for (
        let row = 5;
        row < products.length + 5;
        row++
      ) {
        const cell = sheet.cell(row, increaseColumn);
        const value = cell.value();

        if (typeof value === "number") {
          cell.value(value / 100);
        }
      }

      sheet.column("A").width = 32;
      sheet.column("B").width = 15;
      sheet.column("C").width = 20;
      sheet.column("D").width = 20;

      for (
        let column = 5;
        column <= lastColumn;
        column++
      ) {
        sheet.column(column).width = 19;
      }

      sheet.column(lastColumn).width = 25;

      sheet.freezePanes(4, 1);

      const buffer = await workbook.outputAsync();

      res.setHeader(
        "Content-Type",
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      );

      res.setHeader(
        "Content-Disposition",
        `attachment; filename="processedMeals-Cost-Report-${date}.xlsx"`,
      );

      res.setHeader(
        "Content-Length",
        buffer.byteLength,
      );

      return res.send(buffer);
    } catch (error) {
      console.error(
        "processedMeals reports Excel export error:",
        error,
      );

      return res.status(500).json({
        success: false,
        message:
          "حدث خطأ أثناء تصدير تقرير تكاليف المنتجات المصنعة إلى Excel",

        ...(process.env.NODE_ENV !== "production"
          ? { error: error.message }
          : {}),
      });
    }
  }
}

export default processedMealsManagementReportsController;
