
import { retailPoolPromise, sql } from "../config/db.js";

const SELLING_CATEGORIES = [
  "الإسكندرية",
  "القاهرة",
  "المنصورة",
  "الساحل الشمالي",
  "الغردقة",
  "الجيزة",
  "أسيوط",
];

const cleanText = (value) => String(value ?? "").trim();

const isValidDate = (value) => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(value ?? ""))) return false;

  const date = new Date(`${value}T00:00:00.000Z`);

  return (
    !Number.isNaN(date.getTime()) &&
    date.toISOString().slice(0, 10) === value
  );
};

const getDateString = (date) => {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");

  return `${year}-${month}-${day}`;
};

const getPeriodRange = (period, asOfDate) => {
  const end = new Date(`${asOfDate}T00:00:00.000Z`);
  const start = new Date(end);

  if (period === "week") {
    start.setUTCDate(start.getUTCDate() - 6);
  } else if (period === "year") {
    start.setUTCMonth(start.getUTCMonth() - 11, 1);
  } else {
    start.setUTCDate(1);
  }

  return {
    fromDate: getDateString(start),
    toDate: asOfDate,
    period,
  };
};

const getAsOfDate = (req) => {
  const requestedDate = cleanText(req.query.date);

  return isValidDate(requestedDate)
    ? requestedDate
    : getDateString(new Date());
};

const getPeriod = (req) => {
  const periodValue = cleanText(req.query.period).toLowerCase();

  return ["week", "month", "year"].includes(periodValue)
    ? periodValue
    : "month";
};

const sendError = (res, error, action = "load dashboard") => {
  console.error(`[PricingDashboard] Failed to ${action}:`, error);

  return res.status(500).json({
    success: false,
    message: "حدث خطأ أثناء تحميل لوحة تحكم إدارة التسعير.",
    error:
      process.env.NODE_ENV === "development"
        ? error.message
        : undefined,
  });
};

const normalizeFishProducts = (rows = []) => {
  return rows.map((row) => {
    const currentCost =
      row.currentCost === null || row.currentCost === undefined
        ? null
        : Number(row.currentCost);

    const averageFishMargin =
      row.averageMargin === null || row.averageMargin === undefined
        ? null
        : Number(row.averageMargin);

    let categoryMargins = [];

    try {
      categoryMargins = row.categoryMargins
        ? JSON.parse(row.categoryMargins)
        : [];
    } catch (error) {
      console.error(
        "[PricingDashboard] Failed to parse fish category margins:",
        error,
      );
    }

    return {
      itemean: cleanText(row.itemean),
      barcode: cleanText(row.barcode),
      productName: cleanText(row.productName),
      unit: row.unit ?? null,
      flavour: row.flavour ?? null,
      fishTypeCode: cleanText(row.fishTypeCode),
      costBarcode: cleanText(row.costBarcode),
      currentCost,
      retailPrice:
        row.retailPrice === null || row.retailPrice === undefined
          ? null
          : Number(row.retailPrice),
      entryDate: row.entryDate ?? null,
      lastTransactionDate: row.lastTransactionDate ?? null,
      costCreatedAt: row.costCreatedAt ?? null,
      batchId: row.batchId ?? null,
      costNumber: row.costNumber ?? null,
      selectionType: row.selectionType ?? null,
      averageMargin: averageFishMargin,
      marginCount: Number(row.marginCount ?? 0),
      categoryMargins,
      needsCostReview: currentCost === null || currentCost <= 0,
      needsMarginReview: Number(row.marginCount ?? 0) === 0,
    };
  });
};

const pricingDashboardController = {
  /**
   * GET /pricing-dashboard?period=week|month|year&date=YYYY-MM-DD
   *
   * Main pricing dashboard.
   * Fish detailed products are intentionally excluded from this request.
   */
  async getDashboard(req, res) {
    try {
      const period = getPeriod(req);
      const asOfDate = getAsOfDate(req);

      const { fromDate, toDate } = getPeriodRange(period, asOfDate);

      const pool = await retailPoolPromise;

      const [
        statsResult,
        exchangeResult,
        productsResult,
        fishResult,
        fishHistoryResult,
        eggsResult,
      ] = await Promise.all([
        pool
          .request()
          .input("AsOfDate", sql.Date, asOfDate)
          .query(`
            SELECT
              (SELECT COUNT_BIG(*)
               FROM dbo.CostProducts cp
               WHERE cp.IsActive = 1) AS ActiveProducts,

              (SELECT COUNT_BIG(DISTINCT cps.SupplierId)
               FROM dbo.CostProductSuppliers cps
               INNER JOIN dbo.CostProducts cp
                 ON cp.Id = cps.ProductId
               WHERE cps.IsActive = 1
                 AND cp.IsActive = 1) AS ActiveSuppliers,

              (SELECT COUNT_BIG(*)
               FROM dbo.sys_branch) AS Branches,

              (SELECT COUNT_BIG(*)
               FROM dbo.DailyExchanges
               WHERE ExchangeDate <= @AsOfDate) AS ExchangeRecords,

              (SELECT COUNT_BIG(*)
               FROM dbo.FishTypes) AS FishTypes;
          `),

        pool
          .request()
          .input("FromDate", sql.Date, fromDate)
          .input("ToDate", sql.Date, toDate)
          .query(`
            SELECT
              Id AS exchangeId,
              ExchangeDate AS exchangeDate,
              WhitePrice AS whitePrice,
              BaladiPrice AS baladiPrice,
              Notes AS notes
            FROM dbo.DailyExchanges
            WHERE ExchangeDate >= @FromDate
              AND ExchangeDate < DATEADD(DAY, 1, @ToDate)
            ORDER BY ExchangeDate ASC, Id ASC;
          `),

        pool
          .request()
          .input("AsOfDate", sql.Date, asOfDate)
          .query(`
            ;WITH LatestMargins AS (
              SELECT
                pm.ProductId,
                pm.SellingCategory,
                pm.ProfitMargin,
                ROW_NUMBER() OVER (
                  PARTITION BY pm.ProductId, pm.SellingCategory
                  ORDER BY pm.StartDate DESC, pm.Id DESC
                ) AS rn
              FROM dbo.ProductProfitMargins pm
              WHERE pm.StartDate <= @AsOfDate
                AND (
                  pm.EndDate IS NULL
                  OR pm.EndDate >= @AsOfDate
                )
            ),
            MarginSummary AS (
              SELECT
                ProductId,
                AVG(CAST(ProfitMargin AS DECIMAL(18, 4))) AS AverageMargin,
                COUNT(*) AS ActiveMarginCount
              FROM LatestMargins
              WHERE rn = 1
              GROUP BY ProductId
            ),
            ProductExchangeType AS (
              SELECT
                cp.Id AS ProductId,
                COALESCE(
                  latestAssignment.ExchangeType,
                  cp.ExchangeType,
                  'WHITE'
                ) AS ExchangeType
              FROM dbo.CostProducts cp
              OUTER APPLY (
                SELECT TOP (1)
                  dep.ExchangeType
                FROM dbo.DailyExchangeProducts dep
                INNER JOIN dbo.DailyExchanges dx
                  ON dx.Id = dep.ExchangeId
                WHERE dep.ProductId = cp.Id
                  AND dx.ExchangeDate <= @AsOfDate
                ORDER BY
                  dx.ExchangeDate DESC,
                  dx.Id DESC,
                  dep.Id DESC
              ) latestAssignment
            ),
            CurrentExchange AS (
              SELECT TOP (1)
                dx.Id,
                dx.ExchangeDate,
                dx.WhitePrice,
                dx.BaladiPrice
              FROM dbo.DailyExchanges dx
              WHERE dx.ExchangeDate <= @AsOfDate
              ORDER BY dx.ExchangeDate DESC, dx.Id DESC
            ),
            SupplierCostCandidates AS (
              SELECT
                cp.Id AS ProductId,
                CAST(
                  CASE
                    WHEN ISNULL(
                      sfp.CalculationMethod,
                      'AMOUNT_THEN_FACTOR'
                    ) = 'FACTOR_THEN_AMOUNT'
                      THEN
                        market.ExchangePrice * candidate.Factor
                        + candidate.AdditionalAmount
                    ELSE
                      (
                        market.ExchangePrice
                        + candidate.AdditionalAmount
                      ) * candidate.Factor
                  END AS DECIMAL(18, 3)
                ) AS CandidateCost
              FROM dbo.CostProducts cp
              INNER JOIN dbo.CostProductSuppliers cps
                ON cps.ProductId = cp.Id
               AND cps.IsActive = 1
              INNER JOIN dbo.SupplierFactors sf
                ON sf.SupplierId = cps.SupplierId
               AND sf.StartDate <= @AsOfDate
               AND (
                 sf.EndDate IS NULL
                 OR sf.EndDate >= @AsOfDate
               )
              INNER JOIN dbo.SupplierFactorProducts sfp
                ON sfp.SupplierFactorId = sf.Id
               AND sfp.ProductId = cp.Id
              CROSS JOIN CurrentExchange dx
              INNER JOIN ProductExchangeType pet
                ON pet.ProductId = cp.Id
              CROSS APPLY (
                SELECT
                  CASE
                    WHEN UPPER(pet.ExchangeType) = 'BALADI'
                      THEN dx.BaladiPrice
                    ELSE dx.WhitePrice
                  END AS ExchangePrice
              ) market
              CROSS APPLY (
                SELECT
                  sfp.BaseFactor AS Factor,
                  ISNULL(sfp.BaseAdditionalAmount, 0) AS AdditionalAmount

                UNION ALL

                SELECT
                  sfo.Factor,
                  ISNULL(sfo.AdditionalAmount, 0)
                FROM dbo.SupplierFactorBranchOverrides sfo
                WHERE sfo.SupplierFactorProductId = sfp.Id
              ) candidate
              WHERE UPPER(ISNULL(cp.ProductCategory, '')) = 'POULTRY'
                AND candidate.Factor > 0
                AND market.ExchangePrice > 0
            ),
            HighestSupplierCost AS (
              SELECT
                ProductId,
                MAX(CandidateCost) AS HighestSupplierCost
              FROM SupplierCostCandidates
              GROUP BY ProductId
            ),
            CurrentManufacturingCost AS (
              SELECT
                cp.Id AS ProductId,
                pcc.UnitCost,
                pcc.TotalCost,
                pcc.EffectiveDate,
                ROW_NUMBER() OVER (
                  PARTITION BY cp.Id
                  ORDER BY pcc.EffectiveDate DESC, pcc.Id DESC
                ) AS rn
              FROM dbo.CostProducts cp
              INNER JOIN dbo.ProductCurrentCosts pcc
                ON pcc.ProductId = cp.Id
              WHERE pcc.EffectiveDate <= @AsOfDate
                AND UPPER(ISNULL(cp.ProductCategory, ''))
                    IN ('MANUFACTURED', 'PACKED')
            )
            SELECT
              cp.Id AS productId,
              cp.ProductCode AS productCode,
              LTRIM(RTRIM(ISNULL(cp.Itemean, ''))) AS itemean,
              LTRIM(RTRIM(ISNULL(cp.Barcode, ''))) AS barcode,
              cp.ProductName AS productName,
              cp.ProductCategory AS productCategory,
              cp.BaseUnit AS baseUnit,

              CASE
                WHEN UPPER(ISNULL(cp.ProductCategory, '')) = 'POULTRY'
                  THEN hsc.HighestSupplierCost
                WHEN UPPER(ISNULL(cp.ProductCategory, ''))
                     IN ('MANUFACTURED', 'PACKED')
                  THEN mc.UnitCost
                ELSE NULL
              END AS currentCost,

              mc.TotalCost AS manufacturingTotalCost,
              mc.EffectiveDate AS costEffectiveDate,
              ms.AverageMargin AS averageMargin,
              ISNULL(ms.ActiveMarginCount, 0) AS activeMarginCount,

              CASE
                WHEN
                  CASE
                    WHEN UPPER(ISNULL(cp.ProductCategory, '')) = 'POULTRY'
                      THEN hsc.HighestSupplierCost
                    WHEN UPPER(ISNULL(cp.ProductCategory, ''))
                         IN ('MANUFACTURED', 'PACKED')
                      THEN mc.UnitCost
                    ELSE NULL
                  END IS NULL
                  THEN CAST(1 AS BIT)
                ELSE CAST(0 AS BIT)
              END AS needsCostReview,

              CASE
                WHEN ISNULL(ms.ActiveMarginCount, 0) = 0
                  THEN CAST(1 AS BIT)
                ELSE CAST(0 AS BIT)
              END AS needsMarginReview

            FROM dbo.CostProducts cp
            LEFT JOIN HighestSupplierCost hsc
              ON hsc.ProductId = cp.Id
            LEFT JOIN CurrentManufacturingCost mc
              ON mc.ProductId = cp.Id
             AND mc.rn = 1
            LEFT JOIN MarginSummary ms
              ON ms.ProductId = cp.Id
            WHERE cp.IsActive = 1
              AND UPPER(ISNULL(cp.ProductCategory, ''))
                  IN ('POULTRY', 'MANUFACTURED', 'PACKED')
            ORDER BY cp.ProductName;
          `),

        pool
          .request()
          .input("AsOfDate", sql.Date, asOfDate)
          .query(`
            ;WITH LatestFishCosts AS (
              SELECT
                LTRIM(RTRIM(b.Iteamean)) AS itemean,
                LTRIM(RTRIM(bi.Barcode)) AS barcode,
                ft.Code AS fishTypeCode,
                bi.NewCostPrice AS costPrice,
                b.CreatedAt,
                ROW_NUMBER() OVER (
                  PARTITION BY
                    LTRIM(RTRIM(b.Iteamean)),
                    LTRIM(RTRIM(bi.Barcode)),
                    ft.Code
                  ORDER BY b.CreatedAt DESC, b.Id DESC, bi.Id DESC
                ) AS rn
              FROM dbo.FishCostBatches b
              INNER JOIN dbo.FishTypes ft
                ON ft.Id = b.FishTypeId
              INNER JOIN dbo.FishCostBatchItems bi
                ON bi.BatchId = b.Id
              WHERE b.CreatedAt < DATEADD(DAY, 1, @AsOfDate)
            ),
            LatestFishMargins AS (
              SELECT
                LTRIM(RTRIM(m.Iteamean)) AS itemean,
                LTRIM(RTRIM(m.Barcode)) AS barcode,
                ft.Code AS fishTypeCode,
                m.SellingCategory,
                m.MarginPercentage,
                ROW_NUMBER() OVER (
                  PARTITION BY
                    LTRIM(RTRIM(m.Iteamean)),
                    LTRIM(RTRIM(m.Barcode)),
                    m.SellingCategory,
                    m.FishTypeId
                  ORDER BY m.CreatedAt DESC, m.Id DESC
                ) AS rn
              FROM dbo.FishProfitMargins m
              INNER JOIN dbo.FishTypes ft
                ON ft.Id = m.FishTypeId
              WHERE m.CreatedAt < DATEADD(DAY, 1, @AsOfDate)
            )
            SELECT
              (SELECT COUNT_BIG(*) FROM dbo.FishTypes) AS fishTypeCount,
              (SELECT COUNT_BIG(*) FROM dbo.FishBarcodeGroups) AS barcodeGroupCount,
              (SELECT COUNT_BIG(*) FROM LatestFishCosts WHERE rn = 1)
                AS costedBarcodeCount,
              (SELECT COUNT_BIG(*) FROM LatestFishMargins WHERE rn = 1)
                AS activeMarginRecords,
              (SELECT AVG(CAST(MarginPercentage AS DECIMAL(18, 4)))
               FROM LatestFishMargins
               WHERE rn = 1) AS averageMargin;
          `),

        pool
          .request()
          .input("FromDate", sql.Date, fromDate)
          .input("ToDate", sql.Date, toDate)
          .query(`
            SELECT
              COUNT_BIG(*) AS batchCount,
              MAX(CreatedAt) AS latestBatchAt,
              COUNT(DISTINCT Iteamean) AS affectedCards
            FROM dbo.FishCostBatches
            WHERE CreatedAt >= @FromDate
              AND CreatedAt < DATEADD(DAY, 1, @ToDate);
          `),

        // Egg pricing statistics and exchange history.
        pool
          .request()
          .input("AsOfDate", sql.Date, asOfDate)
          .input("FromDate", sql.Date, fromDate)
          .input("ToDate", sql.Date, toDate)
          .query(`
            ;WITH LatestEggPrices AS (
              SELECT
                h.id,
                h.exchange_date,
                h.saved_at,
                h.exchange_type_id,
                h.exchange_name_snapshot,
                h.egg_type,
                h.egg_type_label_snapshot,
                h.price,
                h.is_average,
                ROW_NUMBER() OVER (
                  PARTITION BY
                    h.exchange_type_id,
                    h.egg_type
                  ORDER BY
                    h.exchange_date DESC,
                    h.saved_at DESC,
                    h.id DESC
                ) AS rn
              FROM dbo.EggExchangePriceHistory h
              WHERE h.exchange_date < DATEADD(DAY, 1, @AsOfDate)
            )
            SELECT
              (
                SELECT COUNT_BIG(*)
                FROM dbo.CostProducts
                WHERE IsActive = 1
                  AND UPPER(
                    LTRIM(RTRIM(ISNULL(ProductCategory, '')))
                  ) = 'EGG'
              ) AS activeProducts,

              (
                SELECT COUNT_BIG(*)
                FROM dbo.EggExchangeTypes
                WHERE is_active = 1
              ) AS activeExchangeTypes,

              (
                SELECT COUNT_BIG(*)
                FROM dbo.EggExchangeAssignments
              ) AS activeAssignments,

              (
                SELECT COUNT_BIG(*)
                FROM dbo.EggExchangePriceHistory
                WHERE exchange_date < DATEADD(DAY, 1, @AsOfDate)
              ) AS totalExchangeRecords,

              (
                SELECT COUNT_BIG(*)
                FROM dbo.EggExchangePriceHistory
                WHERE exchange_date >= @FromDate
                  AND exchange_date < DATEADD(DAY, 1, @ToDate)
              ) AS exchangeRecordsInPeriod,

              (
                SELECT MAX(exchange_date)
                FROM dbo.EggExchangePriceHistory
                WHERE exchange_date < DATEADD(DAY, 1, @AsOfDate)
              ) AS latestExchangeDate,

              (
                SELECT
                  id,
                  exchange_date AS exchangeDate,
                  saved_at AS savedAt,
                  exchange_type_id AS exchangeTypeId,
                  exchange_name_snapshot AS exchangeName,
                  egg_type AS eggType,
                  egg_type_label_snapshot AS eggTypeLabel,
                  price,
                  is_average AS isAverage
                FROM LatestEggPrices
                WHERE rn = 1
                ORDER BY exchange_date DESC, exchange_type_id, egg_type
                FOR JSON PATH
              ) AS latestPricesJson,

              (
                SELECT
                  h.id,
                  h.exchange_date AS exchangeDate,
                  h.saved_at AS savedAt,
                  h.exchange_type_id AS exchangeTypeId,
                  h.exchange_name_snapshot AS exchangeName,
                  h.egg_type AS eggType,
                  h.egg_type_label_snapshot AS eggTypeLabel,
                  h.price,
                  h.is_average AS isAverage,
                  h.save_batch_id AS saveBatchId
                FROM dbo.EggExchangePriceHistory h
                WHERE h.exchange_date >= @FromDate
                  AND h.exchange_date < DATEADD(DAY, 1, @ToDate)
                ORDER BY
                  h.exchange_date ASC,
                  h.saved_at ASC,
                  h.id ASC
                FOR JSON PATH
              ) AS periodPricesJson,

              (
                SELECT
                  cp.Id AS id,
                  cp.ProductCode AS productCode,
                  LTRIM(RTRIM(ISNULL(cp.Itemean, ''))) AS itemean,
                  LTRIM(RTRIM(ISNULL(cp.Barcode, ''))) AS barcode,
                  cp.ProductName AS name,
                  cp.BaseUnit AS baseUnit,
                  cp.CreatedAt AS createdAt
                FROM dbo.CostProducts cp
                WHERE cp.IsActive = 1
                  AND UPPER(LTRIM(RTRIM(ISNULL(cp.ProductCategory, '')))) = 'EGG'
                ORDER BY cp.ProductName
                FOR JSON PATH
              ) AS basicProductsJson,

              (
                SELECT
                  manufactured.Id AS id,
                  manufactured.ProductCode AS productCode,
                  LTRIM(RTRIM(ISNULL(manufactured.Itemean, ''))) AS itemean,
                  LTRIM(RTRIM(ISNULL(manufactured.Barcode, ''))) AS barcode,
                  manufactured.ProductName AS name,
                  manufactured.BaseUnit AS baseUnit,
                  recipe.Id AS recipeId,
                  recipe.EffectiveDate AS costDate,
                  recipe.OutputQuantity AS outputQuantity,
                  currentCost.TotalCost AS totalCost,
                  currentCost.UnitCost AS unitCost,
                  JSON_QUERY((
                    SELECT
                      recipeItem.Id AS id,
                      component.Id AS componentProductId,
                      component.ProductName AS productName,
                      LTRIM(RTRIM(ISNULL(component.Barcode, ''))) AS barcode,
                      LTRIM(RTRIM(ISNULL(component.Itemean, ''))) AS itemean,
                      recipeItem.Quantity AS eggsUsed,
                      recipeItem.Notes AS notes
                    FROM dbo.ProductRecipeItems recipeItem
                    INNER JOIN dbo.CostProducts component
                      ON component.Id = recipeItem.ComponentProductId
                    WHERE recipeItem.RecipeId = recipe.Id
                      AND component.IsActive = 1
                      AND UPPER(LTRIM(RTRIM(ISNULL(component.ProductCategory, '')))) = 'EGG'
                    ORDER BY recipeItem.SortOrder, recipeItem.Id
                    FOR JSON PATH
                  )) AS ingredients
                FROM dbo.CostProducts manufactured
                INNER JOIN dbo.ProductRecipes recipe
                  ON recipe.ProductId = manufactured.Id
                 AND recipe.IsActive = 1
                OUTER APPLY (
                  SELECT TOP (1)
                    pcc.TotalCost,
                    pcc.UnitCost
                  FROM dbo.ProductCurrentCosts pcc
                  WHERE pcc.ProductId = manufactured.Id
                    AND pcc.EffectiveDate < DATEADD(DAY, 1, @AsOfDate)
                  ORDER BY pcc.EffectiveDate DESC, pcc.Id DESC
                ) currentCost
                WHERE manufactured.IsActive = 1
                  AND UPPER(LTRIM(RTRIM(ISNULL(manufactured.ProductCategory, '')))) = 'EGG_MANUFACTURED'
                  AND EXISTS (
                    SELECT 1
                    FROM dbo.ProductRecipeItems recipeItem
                    INNER JOIN dbo.CostProducts component
                      ON component.Id = recipeItem.ComponentProductId
                    WHERE recipeItem.RecipeId = recipe.Id
                      AND component.IsActive = 1
                      AND UPPER(LTRIM(RTRIM(ISNULL(component.ProductCategory, '')))) = 'EGG'
                  )
                ORDER BY manufactured.ProductName
                FOR JSON PATH
              ) AS manufacturedProductsJson;
          `),
      ]);

      const products = (productsResult.recordset ?? []).map((row) => {
        const cost =
          row.currentCost === null ? null : Number(row.currentCost);

        const margin =
          row.averageMargin === null ? null : Number(row.averageMargin);

        return {
          ...row,
          currentCost: cost,
          manufacturingTotalCost:
            row.manufacturingTotalCost === null
              ? null
              : Number(row.manufacturingTotalCost),
          averageMargin: margin,
          activeMarginCount: Number(row.activeMarginCount ?? 0),
          indicativeSellingPrice:
            cost !== null && margin !== null
              ? Math.round(cost * (1 + margin / 100))
              : null,
          needsCostReview: Boolean(row.needsCostReview),
          needsMarginReview: Boolean(row.needsMarginReview),
        };
      });

      const alerts = products
        .filter(
          (product) =>
            product.needsCostReview || product.needsMarginReview,
        )
        .map((product) => ({
          productId: product.productId,
          productName: product.productName,
          productCode: product.productCode,
          productCategory: product.productCategory,
          issues: [
            ...(product.needsCostReview ? ["MISSING_COST"] : []),
            ...(product.needsMarginReview ? ["MISSING_MARGIN"] : []),
          ],
        }));

      const costsAvailable = products.filter(
        (product) =>
          product.currentCost !== null && product.currentCost > 0,
      );

      const marginsAvailable = products.filter(
        (product) => product.averageMargin !== null,
      );

      const averageMargin = marginsAvailable.length
        ? marginsAvailable.reduce(
            (sum, product) => sum + product.averageMargin,
            0,
          ) / marginsAvailable.length
        : null;

      const statsRow = statsResult.recordset?.[0] ?? {};
      const fishRow = fishResult.recordset?.[0] ?? {};
      const fishHistoryRow = fishHistoryResult.recordset?.[0] ?? {};
      const eggsRow = eggsResult.recordset?.[0] ?? {};

      let eggLatestPrices = [];
      let eggPeriodPrices = [];
      let eggBasicProducts = [];
      let eggManufacturedProducts = [];

      try {
        eggLatestPrices = eggsRow.latestPricesJson
          ? JSON.parse(eggsRow.latestPricesJson)
          : [];

        eggPeriodPrices = eggsRow.periodPricesJson
          ? JSON.parse(eggsRow.periodPricesJson)
          : [];

        eggBasicProducts = eggsRow.basicProductsJson
          ? JSON.parse(eggsRow.basicProductsJson)
          : [];

        eggManufacturedProducts = eggsRow.manufacturedProductsJson
          ? JSON.parse(eggsRow.manufacturedProductsJson)
          : [];
      } catch (error) {
        console.error(
          "[PricingDashboard] Failed to parse egg exchange data:",
          error,
        );
      }

      return res.status(200).json({
        success: true,
        date: asOfDate,
        period: {
          ...getPeriodRange(period, asOfDate),
        },
        categories: SELLING_CATEGORIES,
        statistics: {
          activeProducts: Number(statsRow.ActiveProducts ?? 0),
          activeSuppliers: Number(statsRow.ActiveSuppliers ?? 0),
          branches: Number(statsRow.Branches ?? 0),
          exchangeRecords: Number(statsRow.ExchangeRecords ?? 0),
          averageProfitMargin: averageMargin,
          productsWithCost: costsAvailable.length,
          productsMissingCost: products.filter(
            (product) => product.needsCostReview,
          ).length,
          productsMissingMargin: products.filter(
            (product) => product.needsMarginReview,
          ).length,
          fishTypes: Number(statsRow.FishTypes ?? 0),
        },
        exchangeTrend: exchangeResult.recordset ?? [],
        products,
        alerts,
        fish: {
          fishTypeCount: Number(fishRow.fishTypeCount ?? 0),
          barcodeGroupCount: Number(fishRow.barcodeGroupCount ?? 0),
          costedBarcodeCount: Number(fishRow.costedBarcodeCount ?? 0),
          activeMarginRecords: Number(fishRow.activeMarginRecords ?? 0),
          averageMargin:
            fishRow.averageMargin === null ||
            fishRow.averageMargin === undefined
              ? null
              : Number(fishRow.averageMargin),
          costActivity: {
            batchCount: Number(fishHistoryRow.batchCount ?? 0),
            latestBatchAt: fishHistoryRow.latestBatchAt ?? null,
            affectedCards: Number(fishHistoryRow.affectedCards ?? 0),
          },
        },
        eggs: {
          activeProducts: Number(eggsRow.activeProducts ?? 0),
          activeExchangeTypes: Number(
            eggsRow.activeExchangeTypes ?? 0,
          ),
          activeAssignments: Number(
            eggsRow.activeAssignments ?? 0,
          ),
          totalExchangeRecords: Number(
            eggsRow.totalExchangeRecords ?? 0,
          ),
          exchangeRecordsInPeriod: Number(
            eggsRow.exchangeRecordsInPeriod ?? 0,
          ),
          latestExchangeDate: eggsRow.latestExchangeDate ?? null,
          latestPrices: eggLatestPrices,
          periodPrices: eggPeriodPrices,
          basicProducts: eggBasicProducts,
          manufacturedProducts: eggManufacturedProducts,
        },
      });
    } catch (error) {
      return sendError(res, error);
    }
  },

  /**
   * GET /pricing-dashboard/products
   * Server-side poultry/manufactured/packed product listing.
   */
  async getProducts(req, res) {
    try {
      const asOfDate = getAsOfDate(req);
      const page = Math.max(
        1,
        Number.parseInt(req.query.page, 10) || 1,
      );
      const pageSize = Math.min(
        100,
        Math.max(10, Number.parseInt(req.query.pageSize, 10) || 25),
      );
      const offset = (page - 1) * pageSize;
      const search = cleanText(req.query.search).slice(0, 200);
      const category = cleanText(req.query.category).toUpperCase();
      const costStatus = cleanText(req.query.costStatus).toLowerCase();
      const marginStatus = cleanText(req.query.marginStatus).toLowerCase();

      const pool = await retailPoolPromise;

      const request = pool
        .request()
        .input("AsOfDate", sql.Date, asOfDate)
        .input(
          "Search",
          sql.NVarChar(200),
          search ? `%${search}%` : null,
        )
        .input("Category", sql.NVarChar(30), category || "ALL")
        .input("CostStatus", sql.VarChar(20), costStatus || "all")
        .input("MarginStatus", sql.VarChar(20), marginStatus || "all")
        .input("Offset", sql.Int, offset)
        .input("PageSize", sql.Int, pageSize);

      const result = await request.query(`
        ;WITH LatestMargins AS (
          SELECT
            pm.ProductId,
            pm.SellingCategory,
            pm.ProfitMargin,
            ROW_NUMBER() OVER (
              PARTITION BY pm.ProductId, pm.SellingCategory
              ORDER BY pm.StartDate DESC, pm.Id DESC
            ) AS rn
          FROM dbo.ProductProfitMargins pm
          WHERE pm.StartDate <= @AsOfDate
            AND (pm.EndDate IS NULL OR pm.EndDate >= @AsOfDate)
        ),
        MarginSummary AS (
          SELECT
            ProductId,
            AVG(CAST(ProfitMargin AS DECIMAL(18, 4))) AS AverageMargin,
            COUNT(*) AS ActiveMarginCount
          FROM LatestMargins
          WHERE rn = 1
          GROUP BY ProductId
        ),
        ProductExchangeType AS (
          SELECT
            cp.Id AS ProductId,
            COALESCE(
              latestAssignment.ExchangeType,
              cp.ExchangeType,
              'WHITE'
            ) AS ExchangeType
          FROM dbo.CostProducts cp
          OUTER APPLY (
            SELECT TOP (1) dep.ExchangeType
            FROM dbo.DailyExchangeProducts dep
            INNER JOIN dbo.DailyExchanges dx
              ON dx.Id = dep.ExchangeId
            WHERE dep.ProductId = cp.Id
              AND dx.ExchangeDate <= @AsOfDate
            ORDER BY dx.ExchangeDate DESC, dx.Id DESC, dep.Id DESC
          ) latestAssignment
        ),
        CurrentExchange AS (
          SELECT TOP (1)
            dx.Id,
            dx.ExchangeDate,
            dx.WhitePrice,
            dx.BaladiPrice
          FROM dbo.DailyExchanges dx
          WHERE dx.ExchangeDate <= @AsOfDate
          ORDER BY dx.ExchangeDate DESC, dx.Id DESC
        ),
        SupplierCostCandidates AS (
          SELECT
            cp.Id AS ProductId,
            CAST(
              CASE
                WHEN ISNULL(sfp.CalculationMethod, 'AMOUNT_THEN_FACTOR')
                     = 'FACTOR_THEN_AMOUNT'
                  THEN market.ExchangePrice * candidate.Factor
                       + candidate.AdditionalAmount
                ELSE (market.ExchangePrice + candidate.AdditionalAmount)
                     * candidate.Factor
              END AS DECIMAL(18, 3)
            ) AS CandidateCost
          FROM dbo.CostProducts cp
          INNER JOIN dbo.CostProductSuppliers cps
            ON cps.ProductId = cp.Id
           AND cps.IsActive = 1
          INNER JOIN dbo.SupplierFactors sf
            ON sf.SupplierId = cps.SupplierId
           AND sf.StartDate <= @AsOfDate
           AND (sf.EndDate IS NULL OR sf.EndDate >= @AsOfDate)
          INNER JOIN dbo.SupplierFactorProducts sfp
            ON sfp.SupplierFactorId = sf.Id
           AND sfp.ProductId = cp.Id
          CROSS JOIN CurrentExchange dx
          INNER JOIN ProductExchangeType pet
            ON pet.ProductId = cp.Id
          CROSS APPLY (
            SELECT
              CASE
                WHEN UPPER(pet.ExchangeType) = 'BALADI'
                  THEN dx.BaladiPrice
                ELSE dx.WhitePrice
              END AS ExchangePrice
          ) market
          CROSS APPLY (
            SELECT
              sfp.BaseFactor AS Factor,
              ISNULL(sfp.BaseAdditionalAmount, 0) AS AdditionalAmount

            UNION ALL

            SELECT
              sfo.Factor,
              ISNULL(sfo.AdditionalAmount, 0)
            FROM dbo.SupplierFactorBranchOverrides sfo
            WHERE sfo.SupplierFactorProductId = sfp.Id
          ) candidate
          WHERE UPPER(ISNULL(cp.ProductCategory, '')) = 'POULTRY'
            AND candidate.Factor > 0
            AND market.ExchangePrice > 0
        ),
        HighestSupplierCost AS (
          SELECT
            ProductId,
            MAX(CandidateCost) AS HighestSupplierCost
          FROM SupplierCostCandidates
          GROUP BY ProductId
        ),
        CurrentManufacturingCost AS (
          SELECT
            cp.Id AS ProductId,
            pcc.UnitCost,
            pcc.TotalCost,
            pcc.EffectiveDate,
            ROW_NUMBER() OVER (
              PARTITION BY cp.Id
              ORDER BY pcc.EffectiveDate DESC, pcc.Id DESC
            ) AS rn
          FROM dbo.CostProducts cp
          INNER JOIN dbo.ProductCurrentCosts pcc
            ON pcc.ProductId = cp.Id
          WHERE pcc.EffectiveDate <= @AsOfDate
            AND UPPER(ISNULL(cp.ProductCategory, ''))
                IN ('MANUFACTURED', 'PACKED')
        )
        SELECT
          cp.Id AS productId,
          cp.ProductCode AS productCode,
          LTRIM(RTRIM(ISNULL(cp.Itemean, ''))) AS itemean,
          LTRIM(RTRIM(ISNULL(cp.Barcode, ''))) AS barcode,
          cp.ProductName AS productName,
          cp.ProductCategory AS productCategory,
          cp.BaseUnit AS baseUnit,
          CASE
            WHEN UPPER(ISNULL(cp.ProductCategory, '')) = 'POULTRY'
              THEN hsc.HighestSupplierCost
            WHEN UPPER(ISNULL(cp.ProductCategory, ''))
                 IN ('MANUFACTURED', 'PACKED')
              THEN mc.UnitCost
            ELSE NULL
          END AS currentCost,
          mc.TotalCost AS manufacturingTotalCost,
          mc.EffectiveDate AS costEffectiveDate,
          ms.AverageMargin AS averageMargin,
          ISNULL(ms.ActiveMarginCount, 0) AS activeMarginCount,
          CASE
            WHEN
              CASE
                WHEN UPPER(ISNULL(cp.ProductCategory, '')) = 'POULTRY'
                  THEN hsc.HighestSupplierCost
                WHEN UPPER(ISNULL(cp.ProductCategory, ''))
                     IN ('MANUFACTURED', 'PACKED')
                  THEN mc.UnitCost
                ELSE NULL
              END IS NULL
              THEN CAST(1 AS BIT)
            ELSE CAST(0 AS BIT)
          END AS needsCostReview,
          CASE
            WHEN ISNULL(ms.ActiveMarginCount, 0) = 0
              THEN CAST(1 AS BIT)
            ELSE CAST(0 AS BIT)
          END AS needsMarginReview
        INTO #Products
        FROM dbo.CostProducts cp
        LEFT JOIN HighestSupplierCost hsc
          ON hsc.ProductId = cp.Id
        LEFT JOIN CurrentManufacturingCost mc
          ON mc.ProductId = cp.Id
         AND mc.rn = 1
        LEFT JOIN MarginSummary ms
          ON ms.ProductId = cp.Id
        WHERE cp.IsActive = 1
          AND UPPER(ISNULL(cp.ProductCategory, ''))
              IN ('POULTRY', 'MANUFACTURED', 'PACKED');

        SELECT
          COUNT_BIG(*) AS totalProducts,
          SUM(CASE WHEN currentCost > 0 THEN CONVERT(BIGINT, 1) ELSE 0 END)
            AS productsWithCost,
          SUM(CASE WHEN currentCost IS NULL OR currentCost <= 0
                   THEN CONVERT(BIGINT, 1) ELSE 0 END)
            AS productsMissingCost,
          SUM(CASE WHEN activeMarginCount > 0
                   THEN CONVERT(BIGINT, 1) ELSE 0 END)
            AS productsWithMargin,
          SUM(CASE WHEN activeMarginCount = 0
                   THEN CONVERT(BIGINT, 1) ELSE 0 END)
            AS productsMissingMargin,
          AVG(CAST(averageMargin AS DECIMAL(18, 4)))
            AS averageProfitMargin
        FROM #Products p
        WHERE (@Search IS NULL OR
               p.productName LIKE @Search OR
               p.productCode LIKE @Search OR
               p.itemean LIKE @Search OR
               p.barcode LIKE @Search)
          AND (@Category = 'ALL' OR UPPER(p.productCategory) = @Category)
          AND (@CostStatus = 'all' OR
               (@CostStatus = 'withCost' AND p.currentCost > 0) OR
               (@CostStatus = 'missingCost' AND
                 (p.currentCost IS NULL OR p.currentCost <= 0)))
          AND (@MarginStatus = 'all' OR
               (@MarginStatus = 'withMargin' AND p.activeMarginCount > 0) OR
               (@MarginStatus = 'missingMargin' AND p.activeMarginCount = 0));

        SELECT
          p.*,
          CASE
            WHEN p.currentCost IS NOT NULL AND p.averageMargin IS NOT NULL
              THEN ROUND(
                p.currentCost * (1 + p.averageMargin / 100.0),
                0
              )
            ELSE NULL
          END AS indicativeSellingPrice,
          margins.categoryMargins
        FROM #Products p
        OUTER APPLY (
          SELECT (
            SELECT
              pm.SellingCategory AS sellingCategory,
              pm.ProfitMargin AS marginPercentage,
              pm.StartDate AS startDate,
              pm.EndDate AS endDate
            FROM dbo.ProductProfitMargins pm
            WHERE pm.ProductId = p.productId
              AND pm.StartDate <= @AsOfDate
              AND (pm.EndDate IS NULL OR pm.EndDate >= @AsOfDate)
              AND NOT EXISTS (
                SELECT 1
                FROM dbo.ProductProfitMargins newer
                WHERE newer.ProductId = pm.ProductId
                  AND newer.SellingCategory = pm.SellingCategory
                  AND newer.StartDate <= @AsOfDate
                  AND (newer.EndDate IS NULL OR newer.EndDate >= @AsOfDate)
                  AND (
                    newer.StartDate > pm.StartDate
                    OR (
                      newer.StartDate = pm.StartDate
                      AND newer.Id > pm.Id
                    )
                  )
              )
            ORDER BY pm.SellingCategory
            FOR JSON PATH
          ) AS categoryMargins
        ) margins
        WHERE (@Search IS NULL OR
               p.productName LIKE @Search OR
               p.productCode LIKE @Search OR
               p.itemean LIKE @Search OR
               p.barcode LIKE @Search)
          AND (@Category = 'ALL' OR UPPER(p.productCategory) = @Category)
          AND (@CostStatus = 'all' OR
               (@CostStatus = 'withCost' AND p.currentCost > 0) OR
               (@CostStatus = 'missingCost' AND
                 (p.currentCost IS NULL OR p.currentCost <= 0)))
          AND (@MarginStatus = 'all' OR
               (@MarginStatus = 'withMargin' AND p.activeMarginCount > 0) OR
               (@MarginStatus = 'missingMargin' AND p.activeMarginCount = 0))
        ORDER BY p.productName, p.productId
        OFFSET @Offset ROWS FETCH NEXT @PageSize ROWS ONLY;
      `);

      const stats = result.recordsets?.[0]?.[0] ?? {};

      const rows = (result.recordsets?.[1] ?? []).map((row) => {
        let categoryMargins = [];

        try {
          categoryMargins = row.categoryMargins
            ? JSON.parse(row.categoryMargins)
            : [];
        } catch (error) {
          console.error(
            "[PricingDashboard] Failed to parse product margins:",
            error,
          );
        }

        const currentCost =
          row.currentCost == null ? null : Number(row.currentCost);

        const averageMargin =
          row.averageMargin == null ? null : Number(row.averageMargin);

        return {
          ...row,
          currentCost,
          manufacturingTotalCost:
            row.manufacturingTotalCost == null
              ? null
              : Number(row.manufacturingTotalCost),
          averageMargin,
          activeMarginCount: Number(row.activeMarginCount ?? 0),
          indicativeSellingPrice:
            row.indicativeSellingPrice == null
              ? null
              : Number(row.indicativeSellingPrice),
          needsCostReview: Boolean(row.needsCostReview),
          needsMarginReview: Boolean(row.needsMarginReview),
          categoryMargins,
        };
      });

      const total = Number(stats.totalProducts ?? 0);

      return res.status(200).json({
        success: true,
        date: asOfDate,
        filters: {
          search,
          category: category || "ALL",
          costStatus: costStatus || "all",
          marginStatus: marginStatus || "all",
        },
        pagination: {
          page,
          pageSize,
          total,
          totalPages: Math.ceil(total / pageSize),
          hasNextPage: offset + rows.length < total,
          hasPreviousPage: page > 1,
        },
        statistics: {
          totalProducts: total,
          productsWithCost: Number(stats.productsWithCost ?? 0),
          productsMissingCost: Number(stats.productsMissingCost ?? 0),
          productsWithMargin: Number(stats.productsWithMargin ?? 0),
          productsMissingMargin: Number(stats.productsMissingMargin ?? 0),
          averageProfitMargin:
            stats.averageProfitMargin == null
              ? null
              : Number(stats.averageProfitMargin),
        },
        products: rows,
      });
    } catch (error) {
      return sendError(res, error, "load pricing products");
    }
  },

  /**
   * GET /pricing-dashboard/fish-products?date=YYYY-MM-DD&page=1&pageSize=200
   *
   * Optimized fish listing:
   * 1. Prepare group, cost and margin keys once.
   * 2. Build the open fish-card list.
   * 3. Resolve cost barcodes.
   * 4. Calculate latest costs and margin status set-wise.
   * 5. Calculate global counters.
   * 6. Load detailed costs and margins for the requested page only.
   */
  async getFishProducts(req, res) {
    try {
      const asOfDate = getAsOfDate(req);

      const requestedPage = Math.max(
        1,
        Number.parseInt(req.query.page, 10) || 1,
      );

      const pageSize = Math.min(
        500,
        Math.max(50, Number.parseInt(req.query.pageSize, 10) || 200),
      );

      const offset = (requestedPage - 1) * pageSize;
      const pool = await retailPoolPromise;

      const fishProductsResult = await pool
        .request()
        .input("AsOfDate", sql.Date, asOfDate)
        .input("Offset", sql.Int, offset)
        .input("PageSize", sql.Int, pageSize)
        .query(`
          SET NOCOUNT ON;

          /*
            المرحلة 1:
            رؤوس مجموعات السمك.
            نحتفظ بها منفصلة حتى لا يتغير تحديد whole
            للمجموعات التي لا تحتوي حاليًا على عناصر فيليه.
          */
          SELECT
            g.Id AS groupId,
            LTRIM(RTRIM(g.Iteamean)) AS itemean,
            LTRIM(RTRIM(g.FullBarcode)) AS fullBarcode
          INTO #FishGroupHeaders
          FROM dbo.FishBarcodeGroups g
          WHERE NULLIF(LTRIM(RTRIM(g.FullBarcode)), '') IS NOT NULL;

          CREATE CLUSTERED INDEX IX_FishGroupHeaders_Key
            ON #FishGroupHeaders(itemean, fullBarcode, groupId);

          /*
            المرحلة 2:
            تجهيز روابط السمكة الكاملة والفيليه مرة واحدة.
          */
          SELECT
            g.Id AS groupId,
            LTRIM(RTRIM(g.Iteamean)) AS itemean,
            LTRIM(RTRIM(g.FullBarcode)) AS fullBarcode,
            LTRIM(RTRIM(gi.FilletBarcode)) AS filletBarcode
          INTO #FishGroups
          FROM dbo.FishBarcodeGroups g
          INNER JOIN dbo.FishBarcodeGroupItems gi
            ON gi.GroupId = g.Id
          WHERE NULLIF(LTRIM(RTRIM(g.FullBarcode)), '') IS NOT NULL
            AND NULLIF(LTRIM(RTRIM(gi.FilletBarcode)), '') IS NOT NULL;

          CREATE CLUSTERED INDEX IX_FishGroups_Key
            ON #FishGroups(itemean, filletBarcode, groupId);

          /*
            المرحلة 3:
            مفاتيح التكلفة الموجودة حتى التاريخ المطلوب.
            هذه المفاتيح تستخدم فقط لتحديد الكروت المؤهلة.
          */
          SELECT DISTINCT
            LTRIM(RTRIM(b.Iteamean)) AS itemean,
            LTRIM(RTRIM(bi.Barcode)) AS barcode
          INTO #FishCostKeys
          FROM dbo.FishCostBatches b
          INNER JOIN dbo.FishCostBatchItems bi
            ON bi.BatchId = b.Id
          WHERE b.CreatedAt < DATEADD(DAY, 1, @AsOfDate)
            AND NULLIF(LTRIM(RTRIM(b.Iteamean)), '') IS NOT NULL
            AND NULLIF(LTRIM(RTRIM(bi.Barcode)), '') IS NOT NULL;

          CREATE UNIQUE CLUSTERED INDEX IX_FishCostKeys_Key
            ON #FishCostKeys(itemean, barcode);

          /*
            المرحلة 4:
            مفاتيح الهوامش الموجودة حتى التاريخ المطلوب.
          */
          SELECT DISTINCT
            LTRIM(RTRIM(m.Iteamean)) AS itemean,
            LTRIM(RTRIM(m.Barcode)) AS barcode
          INTO #FishMarginKeys
          FROM dbo.FishProfitMargins m
          WHERE m.CreatedAt < DATEADD(DAY, 1, @AsOfDate)
            AND NULLIF(LTRIM(RTRIM(m.Iteamean)), '') IS NOT NULL
            AND NULLIF(LTRIM(RTRIM(m.Barcode)), '') IS NOT NULL;

          CREATE UNIQUE CLUSTERED INDEX IX_FishMarginKeys_Key
            ON #FishMarginKeys(itemean, barcode);

          /*
            المرحلة 5:
            تجهيز باركودات المجموعات (كامل + فيليه).
          */
          SELECT
            itemean,
            fullBarcode AS barcode
          INTO #FishGroupKeys
          FROM #FishGroups

          UNION

          SELECT
            itemean,
            filletBarcode AS barcode
          FROM #FishGroups;

          CREATE UNIQUE CLUSTERED INDEX IX_FishGroupKeys_Key
            ON #FishGroupKeys(itemean, barcode);

          /*
            المرحلة 6:
            تحديد كروت السمك المفتوحة والمؤهلة.

            شروط الفتح كما هي:
            - الباركود غير فارغ.
            - transid فارغ أو لا يساوي 9.
            - f27 = 0.

            ويظل الكارت مؤهلًا إذا كان لديه:
            - تكلفة مباشرة.
            - تكلفة للسمكة الكاملة المرتبطة بالفيليه.
            - هامش مسجل.
            - ارتباط بمجموعة سمك.
          */
          SELECT DISTINCT
            LTRIM(RTRIM(iu.itemean)) AS itemean,
            LTRIM(RTRIM(iu.barcode)) AS barcode,
            iu.unit AS unit,
            NULLIF(LTRIM(RTRIM(iu.flavour)), '') AS flavour,
            CAST(ISNULL(iu.costprice, 0) AS DECIMAL(18, 3))
              AS retailCost,
            CAST(ISNULL(iu.retailprice, 0) AS DECIMAL(18, 3))
              AS retailPrice,
            iu.entry_date AS entryDate,
            iu.transdate AS lastTransactionDate,
            CASE
              WHEN EXISTS (
                SELECT 1
                FROM #FishGroupHeaders gh
                WHERE gh.itemean = LTRIM(RTRIM(iu.itemean))
              )
                THEN 'whole'
              ELSE 'normal'
            END AS fishTypeCode
          INTO #FishCards
          FROM dbo.sys_item_units iu
          INNER JOIN dbo.sys_item_flags f
            ON LTRIM(RTRIM(f.itemean)) = LTRIM(RTRIM(iu.itemean))
           AND f.unit = iu.unit
           AND LTRIM(RTRIM(f.barcode)) = LTRIM(RTRIM(iu.barcode))
          WHERE NULLIF(LTRIM(RTRIM(iu.barcode)), '') IS NOT NULL
            AND (iu.transid IS NULL OR iu.transid <> 9)
            AND f.f27 = 0
            AND (
              EXISTS (
                SELECT 1
                FROM #FishCostKeys ck
                WHERE ck.itemean = LTRIM(RTRIM(iu.itemean))
                  AND ck.barcode = LTRIM(RTRIM(iu.barcode))
              )

              OR EXISTS (
                SELECT 1
                FROM #FishGroups fg
                INNER JOIN #FishCostKeys ck
                  ON ck.itemean = fg.itemean
                 AND ck.barcode = fg.fullBarcode
                WHERE fg.itemean = LTRIM(RTRIM(iu.itemean))
                  AND fg.filletBarcode = LTRIM(RTRIM(iu.barcode))
              )

              OR EXISTS (
                SELECT 1
                FROM #FishMarginKeys mk
                WHERE mk.itemean = LTRIM(RTRIM(iu.itemean))
                  AND mk.barcode = LTRIM(RTRIM(iu.barcode))
              )

              OR EXISTS (
                SELECT 1
                FROM #FishGroupKeys gk
                WHERE gk.itemean = LTRIM(RTRIM(iu.itemean))
                  AND gk.barcode = LTRIM(RTRIM(iu.barcode))
              )
            );

          CREATE CLUSTERED INDEX IX_FishCards_Key
            ON #FishCards(itemean, barcode, fishTypeCode);

          /*
            المرحلة 7:
            تحديد باركود التكلفة لكل كارتة.
            الفيليه يأخذ تكلفة باركود السمكة الكاملة.
            اختيار أول مجموعة حسب Id كما في المنطق السابق.
          */
          ;WITH RankedMappings AS (
            SELECT
              fg.itemean,
              fg.filletBarcode,
              fg.fullBarcode,
              ROW_NUMBER() OVER (
                PARTITION BY fg.itemean, fg.filletBarcode
                ORDER BY fg.groupId
              ) AS rn
            FROM #FishGroups fg
          )
          SELECT
            fc.itemean,
            fc.barcode,
            fc.fishTypeCode,
            fc.retailCost,
            COALESCE(
              NULLIF(rm.fullBarcode, ''),
              fc.barcode
            ) AS costBarcode
          INTO #FishCardCostMapping
          FROM #FishCards fc
          LEFT JOIN RankedMappings rm
            ON rm.itemean = fc.itemean
           AND rm.filletBarcode = fc.barcode
           AND rm.rn = 1;

          CREATE CLUSTERED INDEX IX_FishCardCostMapping_Key
            ON #FishCardCostMapping(itemean, barcode, fishTypeCode);

          /*
            المرحلة 8:
            استخراج أحدث تكلفة محفوظة للكروت المؤهلة فقط.
            الترتيب يحافظ على أولوية b.Id ثم bi.Id.
          */
          ;WITH RankedCosts AS (
            SELECT
              pcm.itemean,
              pcm.barcode,
              pcm.fishTypeCode,
              bi.NewCostPrice AS costPrice,
              bi.CostNumber AS costNumber,
              bi.SelectionType AS selectionType,
              b.Id AS batchId,
              b.CreatedAt AS costCreatedAt,
              ROW_NUMBER() OVER (
                PARTITION BY
                  pcm.itemean,
                  pcm.barcode,
                  pcm.fishTypeCode
                ORDER BY b.Id DESC, bi.Id DESC
              ) AS rn
            FROM #FishCardCostMapping pcm
            INNER JOIN dbo.FishCostBatches b
              ON LTRIM(RTRIM(b.Iteamean)) = pcm.itemean
             AND b.CreatedAt < DATEADD(DAY, 1, @AsOfDate)
            INNER JOIN dbo.FishTypes ft
              ON ft.Id = b.FishTypeId
             AND ft.Code = pcm.fishTypeCode
            INNER JOIN dbo.FishCostBatchItems bi
              ON bi.BatchId = b.Id
             AND LTRIM(RTRIM(bi.Barcode)) = pcm.costBarcode
          )
          SELECT
            itemean,
            barcode,
            fishTypeCode,
            costPrice,
            costNumber,
            selectionType,
            batchId,
            costCreatedAt
          INTO #FishLatestCosts
          FROM RankedCosts
          WHERE rn = 1;

          CREATE CLUSTERED INDEX IX_FishLatestCosts_Key
            ON #FishLatestCosts(itemean, barcode, fishTypeCode);

          /*
            المرحلة 9:
            تجهيز مفاتيح الهوامش حسب نوع السمك.
            DISTINCT يمنع تكرار نفس المفتاح في جدول الحالة.
          */
          SELECT DISTINCT
            LTRIM(RTRIM(m.Iteamean)) AS itemean,
            LTRIM(RTRIM(m.Barcode)) AS barcode,
            ft.Code AS fishTypeCode
          INTO #FishMarginStatusKeys
          FROM dbo.FishProfitMargins m
          INNER JOIN dbo.FishTypes ft
            ON ft.Id = m.FishTypeId
          WHERE m.CreatedAt < DATEADD(DAY, 1, @AsOfDate);

          CREATE UNIQUE CLUSTERED INDEX IX_FishMarginStatusKeys_Key
            ON #FishMarginStatusKeys(itemean, barcode, fishTypeCode);

          /*
            المرحلة 10:
            حالة التكلفة والهامش لكل كارتة.
            لا يوجد EXISTS على جدول الهوامش لكل كارتة.
          */
          SELECT
            pcm.itemean,
            pcm.barcode,
            pcm.fishTypeCode,
            CAST(
              CASE
                WHEN lfc.costPrice IS NOT NULL
                  THEN lfc.costPrice
                ELSE pcm.retailCost
              END AS DECIMAL(18, 3)
            ) AS currentCost,
            CAST(
              CASE
                WHEN
                  CASE
                    WHEN lfc.costPrice IS NOT NULL
                      THEN lfc.costPrice
                    ELSE pcm.retailCost
                  END > 0
                  THEN 1
                ELSE 0
              END AS BIGINT
            ) AS hasCost,
            CAST(
              CASE
                WHEN fmk.itemean IS NOT NULL THEN 1
                ELSE 0
              END AS BIGINT
            ) AS hasMargin
          INTO #FishCardStatus
          FROM #FishCardCostMapping pcm
          LEFT JOIN #FishLatestCosts lfc
            ON lfc.itemean = pcm.itemean
           AND lfc.barcode = pcm.barcode
           AND lfc.fishTypeCode = pcm.fishTypeCode
          LEFT JOIN #FishMarginStatusKeys fmk
            ON fmk.itemean = pcm.itemean
           AND fmk.barcode = pcm.barcode
           AND fmk.fishTypeCode = pcm.fishTypeCode;

          CREATE CLUSTERED INDEX IX_FishCardStatus_Key
            ON #FishCardStatus(itemean, barcode, fishTypeCode);

          /*
            المرحلة 11:
            العدادات العامة.
          */
          SELECT
            COUNT_BIG(*) AS totalCount,
            COALESCE(SUM(hasCost), 0) AS productsWithCostCount,
            COALESCE(SUM(hasMargin), 0) AS productsWithMarginCount
          INTO #FishTotals
          FROM #FishCardStatus;

          /*
            المرحلة 12:
            تحديد الصفحة المطلوبة.
          */
          SELECT
            fc.itemean,
            fc.barcode,
            fc.unit,
            fc.flavour,
            fc.retailCost,
            fc.retailPrice,
            fc.entryDate,
            fc.lastTransactionDate,
            fc.fishTypeCode
          INTO #FishPage
          FROM #FishCards fc
          ORDER BY
            fc.itemean,
            fc.barcode,
            fc.fishTypeCode
          OFFSET @Offset ROWS
          FETCH NEXT @PageSize ROWS ONLY;

          CREATE CLUSTERED INDEX IX_FishPage_Key
            ON #FishPage(itemean, barcode, fishTypeCode);

          /*
            المرحلة 13:
            تحديد باركود التكلفة لصفحة النتائج فقط.
          */
          ;WITH RankedPageMappings AS (
            SELECT
              fg.itemean,
              fg.filletBarcode,
              fg.fullBarcode,
              ROW_NUMBER() OVER (
                PARTITION BY fg.itemean, fg.filletBarcode
                ORDER BY fg.groupId
              ) AS rn
            FROM #FishGroups fg
          )
          SELECT
            fp.itemean,
            fp.barcode,
            fp.fishTypeCode,
            COALESCE(
              NULLIF(rpm.fullBarcode, ''),
              fp.barcode
            ) AS costBarcode
          INTO #FishPageCostMapping
          FROM #FishPage fp
          LEFT JOIN RankedPageMappings rpm
            ON rpm.itemean = fp.itemean
           AND rpm.filletBarcode = fp.barcode
           AND rpm.rn = 1;

          CREATE CLUSTERED INDEX IX_FishPageCostMapping_Key
            ON #FishPageCostMapping(itemean, barcode, fishTypeCode);

          /*
            المرحلة 14:
            أحدث تكلفة محفوظة لباركودات الصفحة فقط.
          */
          ;WITH RankedPageCosts AS (
            SELECT
              pcm.itemean,
              pcm.barcode,
              pcm.fishTypeCode,
              bi.NewCostPrice AS costPrice,
              bi.CostNumber AS costNumber,
              bi.SelectionType AS selectionType,
              b.Id AS batchId,
              b.CreatedAt AS costCreatedAt,
              ROW_NUMBER() OVER (
                PARTITION BY
                  pcm.itemean,
                  pcm.barcode,
                  pcm.fishTypeCode
                ORDER BY b.Id DESC, bi.Id DESC
              ) AS rn
            FROM #FishPageCostMapping pcm
            INNER JOIN dbo.FishCostBatches b
              ON LTRIM(RTRIM(b.Iteamean)) = pcm.itemean
             AND b.CreatedAt < DATEADD(DAY, 1, @AsOfDate)
            INNER JOIN dbo.FishTypes ft
              ON ft.Id = b.FishTypeId
             AND ft.Code = pcm.fishTypeCode
            INNER JOIN dbo.FishCostBatchItems bi
              ON bi.BatchId = b.Id
             AND LTRIM(RTRIM(bi.Barcode)) = pcm.costBarcode
          )
          SELECT
            itemean,
            barcode,
            fishTypeCode,
            costPrice,
            costNumber,
            selectionType,
            batchId,
            costCreatedAt
          INTO #LatestFishCosts
          FROM RankedPageCosts
          WHERE rn = 1;

          CREATE CLUSTERED INDEX IX_LatestFishCosts_Key
            ON #LatestFishCosts(itemean, barcode, fishTypeCode);

          /*
            المرحلة 15:
            أحدث هامش لكل تصنيف بيع ولكل كارتة في الصفحة.
          */
          ;WITH RankedMargins AS (
            SELECT
              LTRIM(RTRIM(m.Iteamean)) AS itemean,
              LTRIM(RTRIM(m.Barcode)) AS barcode,
              ft.Code AS fishTypeCode,
              m.SellingCategory,
              m.MarginPercentage,
              m.AdditionalAmount,
              ISNULL(m.RoundingType, '5') AS RoundingType,
              ROW_NUMBER() OVER (
                PARTITION BY
                  LTRIM(RTRIM(m.Iteamean)),
                  LTRIM(RTRIM(m.Barcode)),
                  m.SellingCategory,
                  m.FishTypeId
                ORDER BY m.CreatedAt DESC, m.Id DESC
              ) AS rn
            FROM #FishPage fp
            INNER JOIN dbo.FishProfitMargins m
              ON LTRIM(RTRIM(m.Iteamean)) = fp.itemean
             AND LTRIM(RTRIM(m.Barcode)) = fp.barcode
            INNER JOIN dbo.FishTypes ft
              ON ft.Id = m.FishTypeId
             AND ft.Code = fp.fishTypeCode
            WHERE m.CreatedAt < DATEADD(DAY, 1, @AsOfDate)
          )
          SELECT
            itemean,
            barcode,
            fishTypeCode,
            SellingCategory,
            MarginPercentage,
            AdditionalAmount,
            RoundingType
          INTO #LatestFishMargins
          FROM RankedMargins
          WHERE rn = 1;

          CREATE CLUSTERED INDEX IX_LatestFishMargins_Key
            ON #LatestFishMargins(
              itemean,
              barcode,
              fishTypeCode,
              SellingCategory
            );

          /*
            المرحلة 16:
            تجميع الهوامش مرة واحدة لكل كارتة.
          */
          SELECT
            lm.itemean,
            lm.barcode,
            lm.fishTypeCode,
            AVG(
              CAST(lm.MarginPercentage AS DECIMAL(18, 4))
            ) AS averageMargin,
            COUNT(*) AS marginCount,
            (
              SELECT
                detail.SellingCategory AS sellingCategory,
                detail.MarginPercentage AS marginPercentage,
                detail.AdditionalAmount AS additionalAmount,
                detail.RoundingType AS roundingType
              FROM #LatestFishMargins detail
              WHERE detail.itemean = lm.itemean
                AND detail.barcode = lm.barcode
                AND detail.fishTypeCode = lm.fishTypeCode
              ORDER BY detail.SellingCategory
              FOR JSON PATH
            ) AS categoryMargins
          INTO #FishMarginSummary
          FROM #LatestFishMargins lm
          GROUP BY
            lm.itemean,
            lm.barcode,
            lm.fishTypeCode;

          CREATE CLUSTERED INDEX IX_FishMarginSummary_Key
            ON #FishMarginSummary(itemean, barcode, fishTypeCode);

          /*
            المرحلة 17:
            تكوين بيانات الصفحة النهائية.
          */
          SELECT
            fp.itemean,
            fp.barcode,
            LTRIM(RTRIM(ISNULL(i.a_name, N''))) AS productName,
            fp.unit,
            fp.flavour,
            fp.fishTypeCode,
            pcm.costBarcode,

            CAST(
              CASE
                WHEN lfc.costPrice IS NOT NULL
                  THEN lfc.costPrice
                ELSE fp.retailCost
              END AS DECIMAL(18, 3)
            ) AS currentCost,

            fp.retailPrice,
            fp.entryDate,
            fp.lastTransactionDate,
            lfc.costCreatedAt,
            lfc.batchId,
            lfc.costNumber,
            lfc.selectionType,
            fms.averageMargin,
            ISNULL(fms.marginCount, 0) AS marginCount,
            fms.categoryMargins
          INTO #FishProducts
          FROM #FishPage fp
          INNER JOIN #FishPageCostMapping pcm
            ON pcm.itemean = fp.itemean
           AND pcm.barcode = fp.barcode
           AND pcm.fishTypeCode = fp.fishTypeCode
          LEFT JOIN dbo.sys_item i
            ON LTRIM(RTRIM(i.itemean)) = fp.itemean
          LEFT JOIN #LatestFishCosts lfc
            ON lfc.itemean = fp.itemean
           AND lfc.barcode = fp.barcode
           AND lfc.fishTypeCode = fp.fishTypeCode
          LEFT JOIN #FishMarginSummary fms
            ON fms.itemean = fp.itemean
           AND fms.barcode = fp.barcode
           AND fms.fishTypeCode = fp.fishTypeCode;

          /*
            Result set 1: العدادات العامة.
          */
          SELECT
            totalCount,
            productsWithCostCount,
            productsWithMarginCount
          FROM #FishTotals;

          /*
            Result set 2: بيانات الصفحة الحالية.
          */
          SELECT
            itemean,
            barcode,
            productName,
            unit,
            flavour,
            fishTypeCode,
            costBarcode,
            currentCost,
            retailPrice,
            entryDate,
            lastTransactionDate,
            costCreatedAt,
            batchId,
            costNumber,
            selectionType,
            averageMargin,
            marginCount,
            categoryMargins
          FROM #FishProducts
          ORDER BY productName, itemean, barcode;
        `);

      const totalsRow = fishProductsResult.recordsets?.[0]?.[0] ?? {};
      const pageRows = fishProductsResult.recordsets?.[1] ?? [];

      const fishProducts = normalizeFishProducts(pageRows);

      const productsCount = Number(totalsRow.totalCount ?? 0);
      const productsWithCost = Number(
        totalsRow.productsWithCostCount ?? 0,
      );
      const productsWithMargin = Number(
        totalsRow.productsWithMarginCount ?? 0,
      );

      return res.status(200).json({
        success: true,
        date: asOfDate,
        pagination: {
          page: requestedPage,
          pageSize,
          total: productsCount,
          totalPages: Math.ceil(productsCount / pageSize),
          hasNextPage: offset + fishProducts.length < productsCount,
          hasPreviousPage: requestedPage > 1,
        },
        fish: {
          products: fishProducts,
          productsCount,
          productsWithCost,
          productsMissingCost: productsCount - productsWithCost,
          productsWithMargin,
          productsMissingMargin: productsCount - productsWithMargin,
        },
      });
    } catch (error) {
      return sendError(res, error, "load fish products");
    }
  },
};

export default pricingDashboardController;