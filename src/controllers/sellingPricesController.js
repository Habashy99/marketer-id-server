
import { retailPoolPromise, sql } from "../config/db.js";

/* -------------------------------------------------------------------------- */
/* Constants and Helpers                                                      */
/* -------------------------------------------------------------------------- */

const SELLING_CATEGORIES = [
  "الإسكندرية",
  "القاهرة",
  "المنصورة",
  "الساحل الشمالي",
  "الغردقة",
  "الجيزة",
  "أسيوط",
];

const toText = (value) => String(value ?? "").trim();

const toNumber = (value, fallback = 0) => {
  if (value === null || value === undefined || value === "") {
    return fallback;
  }

  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
};

const roundTo = (value, digits = 3) => {
  const factor = 10 ** digits;
  return Math.round((toNumber(value) + Number.EPSILON) * factor) / factor;
};

const normalizeCalculationMethod = (value) =>
  String(value ?? "").trim().toUpperCase() === "FACTOR_THEN_AMOUNT"
    ? "FACTOR_THEN_AMOUNT"
    : "AMOUNT_THEN_FACTOR";

/**
 * نفس معادلة costRecalculationService.js بالضبط.
 *
 * AMOUNT_THEN_FACTOR:
 * (ExchangePrice + AdditionalAmount) * Factor
 *
 * FACTOR_THEN_AMOUNT:
 * (ExchangePrice * Factor) + AdditionalAmount
 */
const calculateSupplierCost = ({
  exchangePrice,
  additionalAmount,
  factor,
  calculationMethod,
}) => {
  const price = Number(exchangePrice);
  const amount = Number(additionalAmount ?? 0);
  const multiplier = Number(factor);

  if (
    !Number.isFinite(price) ||
    !Number.isFinite(amount) ||
    !Number.isFinite(multiplier) ||
    price <= 0 ||
    multiplier <= 0
  ) {
    return null;
  }

  const method = normalizeCalculationMethod(calculationMethod);

  const result =
    method === "FACTOR_THEN_AMOUNT"
      ? price * multiplier + amount
      : (price + amount) * multiplier;

  if (!Number.isFinite(result) || result <= 0) {
    return null;
  }

  return roundTo(result, 3);
};

const isValidDate = (value) => {
  if (!value) return false;
  return !Number.isNaN(new Date(value).getTime());
};

const getDate = (value) => {
  if (isValidDate(value)) {
    return new Date(value).toISOString().slice(0, 10);
  }

  return new Date().toISOString().slice(0, 10);
};

const getAsOfDate = (req) => getDate(req.query.date);

const getCreatedBy = (req) => {
  const value =
    req.user?.id ??
    req.user?.userId ??
    req.user?.UserId ??
    req.user?.userid ??
    null;

  const number = Number(value);

  return Number.isInteger(number) && number > 0 ? number : null;
};

const sendError = (res, error, message) => {
  console.error(`[SellingPrices] ${message}`, error);

  return res.status(500).json({
    success: false,
    message,
    error: process.env.NODE_ENV === "development" ? error.message : undefined,
  });
};

const getSupplierNames = async (supplierIds) => {
  const uniqueIds = [
    ...new Set(
      supplierIds.map(Number).filter((id) => Number.isInteger(id) && id > 0),
    ),
  ];

  if (!uniqueIds.length) return new Map();

  const pool = await retailPoolPromise;
  const request = pool.request();

  const parameters = uniqueIds.map((id, index) => {
    const parameterName = `supplier${index}`;
    request.input(parameterName, sql.Int, id);
    return `@${parameterName}`;
  });

  const result = await request.query(`
    SELECT
      supplierno AS supplierId,
      LTRIM(RTRIM(ISNULL(a_name, ''))) AS supplierName,
      LTRIM(RTRIM(ISNULL(l_name, ''))) AS supplierEnglishName
    FROM dbo.sys_supplier
    WHERE supplierno IN (${parameters.join(",")})
  `);

  return new Map(
    result.recordset.map((supplier) => [
      Number(supplier.supplierId),
      supplier,
    ]),
  );
};

const validateSellingCategory = (category) =>
  SELLING_CATEGORIES.includes(toText(category));

const getMarginValue = (margin) => {
  const value = Number(margin);

  if (!Number.isFinite(value) || value < 0 || value > 1000) {
    return null;
  }

  return value;
};

/* -------------------------------------------------------------------------- */
/* Controller                                                                 */
/* -------------------------------------------------------------------------- */

const sellingPricesController = {
  /* ------------------------------------------------------------------------ */
  /* GET /products                                                            */
  /* ------------------------------------------------------------------------ */

  async getProducts(req, res) {
    try {
      const pool = await retailPoolPromise;
      const asOfDate = getAsOfDate(req);

      const result = await pool
        .request()
        .input("AsOfDate", sql.Date, asOfDate)
        .query(`
          SELECT
            cp.Id AS productId,
            cp.ProductCode AS productCode,
            LTRIM(RTRIM(ISNULL(cp.Itemean, ''))) AS itemean,
            LTRIM(RTRIM(ISNULL(cp.Barcode, ''))) AS barcode,
            cp.ProductName AS productName,
            cp.ProductCategory AS productCategory,
            cp.ExchangeType AS exchangeType,
            cp.BaseUnit AS baseUnit,
            cp.IsActive AS isActive,

            CASE
              WHEN UPPER(ISNULL(cp.ProductCategory, ''))
                IN ('MANUFACTURED', 'PACKED')
                THEN CAST(1 AS BIT)

              WHEN EXISTS (
                SELECT 1
                FROM dbo.DailyExchangeProducts dep
                WHERE dep.ProductId = cp.Id
                  AND EXISTS (
                    SELECT 1
                    FROM dbo.DailyExchanges dx
                    WHERE dx.Id = dep.ExchangeId
                      AND dx.ExchangeDate <= @AsOfDate
                  )
              )
                THEN CAST(1 AS BIT)

              WHEN EXISTS (
                SELECT 1
                FROM dbo.CostProductSuppliers cps
                WHERE cps.ProductId = cp.Id
                  AND cps.IsActive = 1
              )
                THEN CAST(1 AS BIT)

              ELSE CAST(0 AS BIT)
            END AS isMarginEligible,

            currentCost.TotalCost AS totalCost,
            currentCost.OutputQuantity AS outputQuantity,
            currentCost.UnitCost AS unitCost,
            currentCost.EffectiveDate AS costEffectiveDate,
            currentCost.RecipeId AS recipeId,

            recipe.VersionNumber AS recipeVersion,
            recipe.OutputUnit AS recipeOutputUnit

          FROM dbo.CostProducts cp

          OUTER APPLY (
            SELECT TOP (1)
              pcc.TotalCost,
              pcc.OutputQuantity,
              pcc.UnitCost,
              pcc.EffectiveDate,
              pcc.RecipeId
            FROM dbo.ProductCurrentCosts pcc
            WHERE pcc.ProductId = cp.Id
              AND pcc.EffectiveDate <= @AsOfDate
            ORDER BY pcc.EffectiveDate DESC, pcc.Id DESC
          ) currentCost

          LEFT JOIN dbo.ProductRecipes recipe
            ON recipe.Id = currentCost.RecipeId

          WHERE cp.IsActive = 1
            AND (
              UPPER(ISNULL(cp.ProductCategory, ''))
                IN ('MANUFACTURED', 'PACKED')

              OR EXISTS (
                SELECT 1
                FROM dbo.DailyExchangeProducts dep
                INNER JOIN dbo.DailyExchanges dx
                  ON dx.Id = dep.ExchangeId
                WHERE dep.ProductId = cp.Id
                  AND dx.ExchangeDate <= @AsOfDate
              )

              OR EXISTS (
                SELECT 1
                FROM dbo.CostProductSuppliers cps
                WHERE cps.ProductId = cp.Id
                  AND cps.IsActive = 1
              )
            )

          ORDER BY cp.ProductName;
        `);

      return res.status(200).json({
        success: true,
        date: asOfDate,
        products: result.recordset,
      });
    } catch (error) {
      return sendError(res, error, "حدث خطأ أثناء جلب المنتجات");
    }
  },

  /* ------------------------------------------------------------------------ */
  /* GET /costs                                                               */
  /* ------------------------------------------------------------------------ */

  async getProductCosts(req, res) {
    try {
      const pool = await retailPoolPromise;
      const asOfDate = getAsOfDate(req);

      const result = await pool
        .request()
        .input("AsOfDate", sql.Date, asOfDate)
        .query(`
          SELECT
            cp.Id AS productId,
            cp.ProductCode AS productCode,
            LTRIM(RTRIM(ISNULL(cp.Itemean, ''))) AS itemean,
            LTRIM(RTRIM(ISNULL(cp.Barcode, ''))) AS barcode,
            cp.ProductName AS productName,
            cp.ProductCategory AS productCategory,
            cp.ExchangeType AS productExchangeType,
            cp.BaseUnit AS baseUnit,

            cps.SupplierId AS supplierId,

            factorData.SupplierFactorId AS supplierFactorId,
            factorData.SupplierFactorProductId AS supplierFactorProductId,

            factorData.BaseFactor AS baseFactor,
            factorData.BaseAdditionalAmount AS baseAdditionalAmount,
            factorData.HighestFactor AS highestFactor,

            ISNULL(factorData.BranchHighestFactor, 0)
              AS branchHighestFactor,

            factorData.AppliedFactor AS factor,
            factorData.AppliedAdditionalAmount AS additionalAmount,
            factorData.CalculationMethod AS calculationMethod,
            factorData.PriceSource AS priceSource,
            factorData.BranchId AS branchId,
            factorData.CalculatedCost AS calculatedFactorCost,

            exchangeData.ExchangeId AS exchangeId,
            exchangeData.ExchangeDate AS exchangeDate,
            exchangeData.ExchangeType AS exchangeType,
            exchangeData.WhitePrice AS whitePrice,
            exchangeData.BaladiPrice AS baladiPrice,
            exchangeData.ExchangePrice AS baseExchangePrice,

            storedCost.ExchangePrice AS supplierExchangePrice,
            storedCost.HighestFactor AS storedHighestFactor,
            storedCost.AdditionalAmount AS storedAdditionalAmount,
            storedCost.CostPrice AS storedCostPrice,

            currentCost.UnitCost AS manufacturingUnitCost,
            currentCost.TotalCost AS manufacturingTotalCost,
            currentCost.OutputQuantity AS manufacturingOutputQuantity,
            currentCost.RecipeId AS recipeId,

            CASE
              WHEN cps.SupplierId IS NULL THEN NULL

              /*
               * الدواجن:
               * عند وجود معامل فعال، نستخدم التكلفة المحسوبة من المعامل
               * وطريقة الحساب والمبلغ الإضافي الحاليين.
               *
               * لا نسمح للتكلفة القديمة في SupplierProductCosts
               * أن تتغلب على الحساب الحالي.
               */
              WHEN UPPER(LTRIM(RTRIM(ISNULL(cp.ProductCategory, ''))))
                = 'POULTRY'
                AND factorData.CalculatedCost IS NOT NULL
                THEN factorData.CalculatedCost

              /*
               * المنتجات الأخرى:
               * نحافظ على مصدر التكلفة المحفوظ السابق.
               */
              WHEN storedCost.CostPrice IS NOT NULL
                THEN storedCost.CostPrice

              WHEN storedCost.ExchangePrice IS NOT NULL
                THEN storedCost.ExchangePrice *
                  COALESCE(
                    NULLIF(storedCost.HighestFactor, 0),
                    NULLIF(factorData.HighestFactor, 0),
                    NULLIF(factorData.BaseFactor, 0),
                    1
                  )

              WHEN UPPER(LTRIM(RTRIM(ISNULL(cp.ProductCategory, ''))))
                = 'POULTRY'
                THEN factorData.CalculatedCost

              ELSE currentCost.UnitCost
            END AS supplierCost,

            CASE
              WHEN UPPER(LTRIM(RTRIM(ISNULL(cp.ProductCategory, ''))))
                = 'POULTRY'
                AND factorData.CalculatedCost IS NOT NULL
                THEN exchangeData.ExchangePrice

              WHEN storedCost.ExchangePrice IS NOT NULL
                THEN storedCost.ExchangePrice

              ELSE exchangeData.ExchangePrice
            END AS appliedExchangePrice,

            CASE
              WHEN UPPER(LTRIM(RTRIM(ISNULL(cp.ProductCategory, ''))))
                = 'POULTRY'
                AND factorData.AppliedFactor IS NOT NULL
                THEN factorData.AppliedFactor

              WHEN storedCost.HighestFactor IS NOT NULL
                THEN storedCost.HighestFactor

              ELSE COALESCE(
                NULLIF(factorData.HighestFactor, 0),
                factorData.BaseFactor
              )
            END AS appliedFactor

          FROM dbo.CostProducts cp

          LEFT JOIN dbo.CostProductSuppliers cps
            ON cps.ProductId = cp.Id
           AND cps.IsActive = 1

          /* -------------------------------------------------------------- */
          /* Latest exchange type assigned to the product                  */
          /* -------------------------------------------------------------- */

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
          ) productExchangeType

          /* -------------------------------------------------------------- */
          /* Latest exchange price                                          */
          /* -------------------------------------------------------------- */

          OUTER APPLY (
            SELECT TOP (1)
              dx.Id AS ExchangeId,
              dx.ExchangeDate,

              COALESCE(
                productExchangeType.ExchangeType,
                cp.ExchangeType,
                'WHITE'
              ) AS ExchangeType,

              dx.WhitePrice,
              dx.BaladiPrice,

              CASE
                WHEN UPPER(COALESCE(
                  productExchangeType.ExchangeType,
                  cp.ExchangeType,
                  'WHITE'
                )) = 'BALADI'
                  THEN dx.BaladiPrice
                ELSE dx.WhitePrice
              END AS ExchangePrice

            FROM dbo.DailyExchanges dx
            WHERE dx.ExchangeDate <= @AsOfDate
            ORDER BY dx.ExchangeDate DESC, dx.Id DESC
          ) exchangeData

          /* -------------------------------------------------------------- */
          /* Current active supplier factor                                 */
          /* Select the highest actual cost, not the highest factor.       */
          /* -------------------------------------------------------------- */

          OUTER APPLY (
            SELECT TOP (1)
              sf.Id AS SupplierFactorId,
              sfp.Id AS SupplierFactorProductId,

              sfp.BaseFactor,
              ISNULL(sfp.BaseAdditionalAmount, 0) AS BaseAdditionalAmount,
              sfp.HighestFactor,

              ISNULL(branchFactor.BranchHighestFactor, 0)
                AS BranchHighestFactor,

              selectedFactor.Factor AS AppliedFactor,
              selectedFactor.AdditionalAmount AS AppliedAdditionalAmount,
              selectedFactor.CalculationMethod,
              selectedFactor.PriceSource,
              selectedFactor.BranchId,
              selectedFactor.CalculatedCost

            FROM dbo.SupplierFactors sf

            INNER JOIN dbo.SupplierFactorProducts sfp
              ON sfp.SupplierFactorId = sf.Id
             AND sfp.ProductId = cp.Id

            /* Compatibility value only: not used to select the cost. */
            OUTER APPLY (
              SELECT
                MAX(sfo.Factor) AS BranchHighestFactor
              FROM dbo.SupplierFactorBranchOverrides sfo
              WHERE sfo.SupplierFactorProductId = sfp.Id
            ) branchFactor

            /*
             * Build candidates from:
             * 1. Base factor + base additional amount.
             * 2. Every branch override + its own additional amount.
             *
             * Factor and additional amount always come from the same row.
             */
            CROSS APPLY (
              SELECT TOP (1)
                candidates.Factor,
                candidates.AdditionalAmount,
                candidates.PriceSource,
                candidates.BranchId,

                CASE
                  WHEN ISNULL(
                    sfp.CalculationMethod,
                    'AMOUNT_THEN_FACTOR'
                  ) = 'FACTOR_THEN_AMOUNT'
                    THEN 'FACTOR_THEN_AMOUNT'
                  ELSE 'AMOUNT_THEN_FACTOR'
                END AS CalculationMethod,

                CAST(
                  ROUND(
                    CASE
                      WHEN ISNULL(
                        sfp.CalculationMethod,
                        'AMOUNT_THEN_FACTOR'
                      ) = 'FACTOR_THEN_AMOUNT'
                        THEN
                          exchangeData.ExchangePrice * candidates.Factor
                          + candidates.AdditionalAmount

                      ELSE
                        (
                          exchangeData.ExchangePrice
                          + candidates.AdditionalAmount
                        ) * candidates.Factor
                    END,
                    3
                  )
                  AS DECIMAL(18, 3)
                ) AS CalculatedCost

              FROM (
                SELECT
                  sfp.BaseFactor AS Factor,
                  ISNULL(sfp.BaseAdditionalAmount, 0)
                    AS AdditionalAmount,
                  N'سعر البورصة العام' AS PriceSource,
                  CAST(NULL AS INT) AS BranchId

                UNION ALL

                SELECT
                  sfo.Factor,
                  ISNULL(sfo.AdditionalAmount, 0),
                  CONCAT(N'فرع رقم ', sfo.BranchId),
                  sfo.BranchId
                FROM dbo.SupplierFactorBranchOverrides sfo
                WHERE sfo.SupplierFactorProductId = sfp.Id
              ) candidates

              WHERE candidates.Factor IS NOT NULL
                AND candidates.Factor > 0

              ORDER BY
                CASE
                  WHEN ISNULL(
                    sfp.CalculationMethod,
                    'AMOUNT_THEN_FACTOR'
                  ) = 'FACTOR_THEN_AMOUNT'
                    THEN
                      exchangeData.ExchangePrice * candidates.Factor
                      + candidates.AdditionalAmount

                  ELSE
                    (
                      exchangeData.ExchangePrice
                      + candidates.AdditionalAmount
                    ) * candidates.Factor
                END DESC
            ) selectedFactor

            WHERE sf.SupplierId = cps.SupplierId
              AND sf.StartDate <= @AsOfDate
              AND (
                sf.EndDate IS NULL
                OR sf.EndDate >= @AsOfDate
              )

            /*
             * إذا كان للمورد أكثر من سجل معامل فعال،
             * نختار السجل صاحب أعلى تكلفة فعلية.
             */
            ORDER BY
              selectedFactor.CalculatedCost DESC,
              sf.StartDate DESC,
              sf.Id DESC,
              sfp.Id DESC
          ) factorData

          /* -------------------------------------------------------------- */
          /* Persisted supplier cost                                        */
          /* Used as fallback, not as priority over a current poultry factor */
          /* -------------------------------------------------------------- */

          OUTER APPLY (
            SELECT TOP (1)
              spc.ExchangePrice,
              spc.HighestFactor,
              spc.AdditionalAmount,
              spc.CostPrice,
              spc.EffectiveDate
            FROM dbo.SupplierProductCosts spc
            WHERE spc.ProductId = cp.Id
              AND spc.SupplierId = cps.SupplierId
              AND spc.EffectiveDate <= @AsOfDate
              AND (
                exchangeData.ExchangeId IS NULL
                OR spc.ExchangeId = exchangeData.ExchangeId
              )
            ORDER BY spc.EffectiveDate DESC, spc.Id DESC
          ) storedCost

          /* -------------------------------------------------------------- */
          /* Manufacturing cost                                             */
          /* -------------------------------------------------------------- */

          OUTER APPLY (
            SELECT TOP (1)
              pcc.UnitCost,
              pcc.TotalCost,
              pcc.OutputQuantity,
              pcc.RecipeId
            FROM dbo.ProductCurrentCosts pcc
            WHERE pcc.ProductId = cp.Id
              AND pcc.EffectiveDate <= @AsOfDate
            ORDER BY pcc.EffectiveDate DESC, pcc.Id DESC
          ) currentCost

          WHERE cp.IsActive = 1
            AND UPPER(LTRIM(RTRIM(ISNULL(cp.ProductCategory, ''))))
              IN ('POULTRY', 'MANUFACTURED', 'PACKED')

          ORDER BY cp.ProductName, cps.SupplierId;
        `);

      const rows = result.recordset;

      const supplierIds = rows
        .map((row) => row.supplierId)
        .filter((id) => id !== null && id !== undefined);

      const supplierNames = await getSupplierNames(supplierIds);

      const grouped = new Map();

      for (const row of rows) {
        const productId = Number(row.productId);

        if (!grouped.has(productId)) {
          grouped.set(productId, {
            productId,
            productCode: row.productCode,
            itemean: row.itemean,
            barcode: row.barcode,
            productName: row.productName,
            productCategory: row.productCategory,
            exchangeType: row.productExchangeType,
            baseUnit: row.baseUnit,

            exchange: row.exchangeId
              ? {
                  exchangeId: row.exchangeId,
                  exchangeDate: row.exchangeDate,
                  exchangeType: row.exchangeType,
                  whitePrice: row.whitePrice,
                  baladiPrice: row.baladiPrice,
                  exchangePrice: row.baseExchangePrice,
                }
              : null,

            manufacturing:
              row.manufacturingUnitCost !== null
                ? {
                    unitCost: row.manufacturingUnitCost,
                    totalCost: row.manufacturingTotalCost,
                    outputQuantity: row.manufacturingOutputQuantity,
                    recipeId: row.recipeId,
                  }
                : null,

            suppliers: [],
          });
        }

        const product = grouped.get(productId);

        if (row.supplierId !== null && row.supplierId !== undefined) {
          const supplierId = Number(row.supplierId);
          const supplier = supplierNames.get(supplierId);

          const cost =
            row.supplierCost === null
              ? null
              : toNumber(row.supplierCost);

          const isPoultry =
            toText(row.productCategory).toUpperCase() === "POULTRY";

          const calculationMethod = normalizeCalculationMethod(
            row.calculationMethod,
          );

          product.suppliers.push({
            supplierId,

            supplierName: supplier?.supplierName || "",
            supplierEnglishName: supplier?.supplierEnglishName || "",

            supplierFactorId: row.supplierFactorId,
            supplierFactorProductId: row.supplierFactorProductId,

            baseFactor: row.baseFactor,
            baseAdditionalAmount: toNumber(row.baseAdditionalAmount),

            highestFactor: row.highestFactor,
            branchHighestFactor: row.branchHighestFactor,

            appliedFactor:
              row.appliedFactor === null || row.appliedFactor === undefined
                ? null
                : toNumber(row.appliedFactor),

            additionalAmount:
              row.additionalAmount === null ||
              row.additionalAmount === undefined
                ? 0
                : toNumber(row.additionalAmount),

            calculationMethod:
              row.calculationMethod == null
                ? null
                : calculationMethod,

            priceSource: row.priceSource || null,
            branchId: row.branchId ?? null,

            exchangePrice:
              row.appliedExchangePrice === null ||
              row.appliedExchangePrice === undefined
                ? null
                : toNumber(row.appliedExchangePrice),

            cost,
            calculatedFactorCost:
              row.calculatedFactorCost === null ||
              row.calculatedFactorCost === undefined
                ? null
                : toNumber(row.calculatedFactorCost),

            hasCost: cost !== null && cost > 0,

            isLiveFactorCalculation:
              isPoultry &&
              row.calculatedFactorCost !== null &&
              row.calculatedFactorCost !== undefined,
          });
        }
      }

      const products = [];

      for (const product of grouped.values()) {
        product.suppliers.sort(
          (a, b) => toNumber(b.cost) - toNumber(a.cost),
        );

        const suppliersWithCost = product.suppliers.filter(
          (supplier) => supplier.hasCost,
        );

        const highestSupplier = suppliersWithCost[0] || null;

        /*
         * Manufactured and packed products may not have direct supplier
         * assignments. Their unit cost comes from ProductCurrentCosts.
         */
        const isManufactured =
          product.productCategory?.toUpperCase() === "MANUFACTURED" ||
          product.productCategory?.toUpperCase() === "PACKED";

        if (
          !product.suppliers.length &&
          isManufactured &&
          product.manufacturing?.unitCost !== null &&
          product.manufacturing?.unitCost !== undefined
        ) {
          product.suppliers.push({
            supplierId: null,
            supplierName: "تكلفة التصنيع",
            supplierEnglishName: "",
            cost: toNumber(product.manufacturing.unitCost),
            hasCost: toNumber(product.manufacturing.unitCost) > 0,
            isManufacturingCost: true,
          });
        }

        product.highestSupplier = highestSupplier;

        product.highestCost = highestSupplier
          ? highestSupplier.cost
          : isManufactured
            ? toNumber(product.manufacturing?.unitCost)
            : null;

        products.push(product);
      }

      /* ------------------------------------------------------------------ */
      /* Active profit margins                                              */
      /* ------------------------------------------------------------------ */

      const marginResult = await pool
        .request()
        .input("AsOfDate", sql.Date, asOfDate)
        .query(`
          SELECT
            Id AS id,
            ProductId AS productId,
            ProfitMargin AS profitMargin,
            SellingCategory AS sellingCategory,
            StartDate AS startDate,
            EndDate AS endDate
          FROM dbo.ProductProfitMargins
          WHERE StartDate <= @AsOfDate
            AND (
              EndDate IS NULL
              OR EndDate >= @AsOfDate
            );
        `);

      const marginsByProduct = new Map();

      for (const margin of marginResult.recordset) {
        const productId = Number(margin.productId);

        if (!marginsByProduct.has(productId)) {
          marginsByProduct.set(productId, {});
        }

        marginsByProduct.get(productId)[margin.sellingCategory] = {
          id: margin.id,
          profitMargin: toNumber(margin.profitMargin),
          startDate: margin.startDate,
          endDate: margin.endDate,
        };
      }

      /* ------------------------------------------------------------------ */
      /* Selling prices                                                     */
      /* ------------------------------------------------------------------ */

      const responseProducts = products.map((product) => {
        const categoryMargins =
          marginsByProduct.get(product.productId) || {};

        const sellingPrices = {};

        for (const category of SELLING_CATEGORIES) {
          const margin =
            categoryMargins[category]?.profitMargin ?? 0;

          const cost = product.highestCost;

          sellingPrices[category] =
            cost === null || cost === undefined
              ? null
              : Math.round(cost * (1 + margin / 100));
        }

        return {
          ...product,
          margins: categoryMargins,
          sellingPrices,
        };
      });

      return res.status(200).json({
        success: true,
        date: asOfDate,
        categories: SELLING_CATEGORIES,
        products: responseProducts,
      });
    } catch (error) {
      return sendError(
        res,
        error,
        "حدث خطأ أثناء حساب تكاليف المنتجات",
      );
    }
  },

  /* ------------------------------------------------------------------------ */
  /* GET /margins                                                             */
  /* ------------------------------------------------------------------------ */

  async getMargins(req, res) {
    try {
      const pool = await retailPoolPromise;
      const asOfDate = getAsOfDate(req);

      const request = pool
        .request()
        .input("AsOfDate", sql.Date, asOfDate);

      let where = `
        WHERE pm.StartDate <= @AsOfDate
          AND (
            pm.EndDate IS NULL
            OR pm.EndDate >= @AsOfDate
          )
      `;

      if (req.query.productId) {
        request.input("ProductId", sql.BigInt, req.query.productId);
        where += " AND pm.ProductId = @ProductId";
      }

      if (req.query.category) {
        request.input(
          "SellingCategory",
          sql.NVarChar(100),
          toText(req.query.category),
        );

        where += " AND pm.SellingCategory = @SellingCategory";
      }

      const result = await request.query(`
        SELECT
          pm.Id AS id,
          pm.ProductId AS productId,
          cp.ProductName AS productName,
          cp.ProductCode AS productCode,
          cp.Itemean AS itemean,
          cp.Barcode AS barcode,
          pm.ProfitMargin AS profitMargin,
          pm.SellingCategory AS sellingCategory,
          pm.StartDate AS startDate,
          pm.EndDate AS endDate,
          pm.CreatedBy AS createdBy,
          pm.CreatedAt AS createdAt
        FROM dbo.ProductProfitMargins pm
        INNER JOIN dbo.CostProducts cp
          ON cp.Id = pm.ProductId
        ${where}
        ORDER BY cp.ProductName, pm.SellingCategory;
      `);

      return res.status(200).json({
        success: true,
        date: asOfDate,
        categories: SELLING_CATEGORIES,
        margins: result.recordset,
      });
    } catch (error) {
      return sendError(res, error, "حدث خطأ أثناء جلب هوامش الربح");
    }
  },

  /* ------------------------------------------------------------------------ */
  /* POST /margins                                                            */
  /* ------------------------------------------------------------------------ */

  async createMargins(req, res) {
    let transaction;

    try {
      const pool = await retailPoolPromise;

      const body = req.body || {};
      const productId = Number(body.productId);
      const startDate = getDate(body.startDate);
      const endDate = body.endDate ? getDate(body.endDate) : null;

      if (!Number.isInteger(productId) || productId <= 0) {
        return res.status(400).json({
          success: false,
          message: "معرّف المنتج غير صحيح",
        });
      }

      if (!isValidDate(body.startDate)) {
        return res.status(400).json({
          success: false,
          message: "تاريخ بداية الفترة غير صحيح",
        });
      }

      if (endDate && endDate < startDate) {
        return res.status(400).json({
          success: false,
          message: "تاريخ نهاية الفترة يجب أن يكون بعد تاريخ البداية",
        });
      }

      const margins = Array.isArray(body.margins)
        ? body.margins
        : [
            {
              sellingCategory: body.sellingCategory,
              profitMargin: body.profitMargin,
            },
          ];

      if (!margins.length) {
        return res.status(400).json({
          success: false,
          message: "لم يتم إرسال هوامش ربح للحفظ",
        });
      }

      const normalizedMargins = margins.map((item) => ({
        sellingCategory: toText(
          item.sellingCategory ?? item.SellingCategory,
        ),
        profitMargin: getMarginValue(
          item.profitMargin ?? item.ProfitMargin,
        ),
      }));

      const invalidMargin = normalizedMargins.find(
        (item) =>
          !validateSellingCategory(item.sellingCategory) ||
          item.profitMargin === null,
      );

      if (invalidMargin) {
        return res.status(400).json({
          success: false,
          message: "إحدى فئات البيع أو نسب الربح غير صحيحة",
          categories: SELLING_CATEGORIES,
        });
      }

      const uniqueCategories = new Set(
        normalizedMargins.map((item) => item.sellingCategory),
      );

      if (uniqueCategories.size !== normalizedMargins.length) {
        return res.status(400).json({
          success: false,
          message: "لا يمكن إرسال نفس فئة البيع أكثر من مرة",
        });
      }

      const productExists = await pool
        .request()
        .input("ProductId", sql.BigInt, productId)
        .query(`
          SELECT TOP (1) Id
          FROM dbo.CostProducts
          WHERE Id = @ProductId;
        `);

      if (!productExists.recordset.length) {
        return res.status(404).json({
          success: false,
          message: "المنتج غير موجود",
        });
      }

      transaction = new sql.Transaction(pool);
      await transaction.begin();

      const createdBy = getCreatedBy(req);
      const inserted = [];

      for (const margin of normalizedMargins) {
        const request = new sql.Request(transaction);

        request
          .input("ProductId", sql.BigInt, productId)
          .input(
            "SellingCategory",
            sql.NVarChar(100),
            margin.sellingCategory,
          )
          .input(
            "ProfitMargin",
            sql.Decimal(18, 4),
            margin.profitMargin,
          )
          .input("StartDate", sql.Date, startDate)
          .input("EndDate", sql.Date, endDate)
          .input("CreatedBy", sql.Int, createdBy);

        await request.query(`
          UPDATE dbo.ProductProfitMargins
          SET EndDate = DATEADD(DAY, -1, @StartDate)
          WHERE ProductId = @ProductId
            AND SellingCategory = @SellingCategory
            AND StartDate < @StartDate
            AND (
              EndDate IS NULL
              OR EndDate >= @StartDate
            );
        `);

        const insertRequest = new sql.Request(transaction);

        insertRequest
          .input("ProductId", sql.BigInt, productId)
          .input(
            "SellingCategory",
            sql.NVarChar(100),
            margin.sellingCategory,
          )
          .input(
            "ProfitMargin",
            sql.Decimal(18, 4),
            margin.profitMargin,
          )
          .input("StartDate", sql.Date, startDate)
          .input("EndDate", sql.Date, endDate)
          .input("CreatedBy", sql.Int, createdBy);

        const insertResult = await insertRequest.query(`
          INSERT INTO dbo.ProductProfitMargins (
            ProductId,
            ProfitMargin,
            StartDate,
            EndDate,
            CreatedBy,
            SellingCategory
          )
          OUTPUT
            INSERTED.Id AS id,
            INSERTED.ProductId AS productId,
            INSERTED.ProfitMargin AS profitMargin,
            INSERTED.StartDate AS startDate,
            INSERTED.EndDate AS endDate,
            INSERTED.SellingCategory AS sellingCategory
          VALUES (
            @ProductId,
            @ProfitMargin,
            @StartDate,
            @EndDate,
            @CreatedBy,
            @SellingCategory
          );
        `);

        inserted.push(insertResult.recordset[0]);
      }

      await transaction.commit();

      return res.status(201).json({
        success: true,
        message: "تم حفظ هوامش الربح بنجاح",
        margins: inserted,
      });
    } catch (error) {
      if (transaction) {
        try {
          await transaction.rollback();
        } catch (rollbackError) {
          console.error("[SellingPrices] Rollback Error:", rollbackError);
        }
      }

      return sendError(res, error, "حدث خطأ أثناء حفظ هوامش الربح");
    }
  },

  /* ------------------------------------------------------------------------ */
  /* PUT /margins/:id                                                         */
  /* ------------------------------------------------------------------------ */

  async updateMargin(req, res) {
    try {
      const pool = await retailPoolPromise;
      const id = Number(req.params.id);
      const body = req.body || {};

      if (!Number.isInteger(id) || id <= 0) {
        return res.status(400).json({
          success: false,
          message: "معرّف فترة هامش الربح غير صحيح",
        });
      }

      const profitMargin = getMarginValue(body.profitMargin);
      const startDate = getDate(body.startDate);
      const endDate = body.endDate ? getDate(body.endDate) : null;

      if (profitMargin === null || !isValidDate(body.startDate)) {
        return res.status(400).json({
          success: false,
          message: "نسبة الربح أو تاريخ البداية غير صحيح",
        });
      }

      if (endDate && endDate < startDate) {
        return res.status(400).json({
          success: false,
          message: "تاريخ النهاية يجب أن يكون بعد تاريخ البداية",
        });
      }

      const result = await pool
        .request()
        .input("Id", sql.BigInt, id)
        .input("ProfitMargin", sql.Decimal(18, 4), profitMargin)
        .input("StartDate", sql.Date, startDate)
        .input("EndDate", sql.Date, endDate)
        .query(`
          UPDATE dbo.ProductProfitMargins
          SET
            ProfitMargin = @ProfitMargin,
            StartDate = @StartDate,
            EndDate = @EndDate
          OUTPUT
            INSERTED.Id AS id,
            INSERTED.ProductId AS productId,
            INSERTED.ProfitMargin AS profitMargin,
            INSERTED.SellingCategory AS sellingCategory,
            INSERTED.StartDate AS startDate,
            INSERTED.EndDate AS endDate
          WHERE Id = @Id;
        `);

      if (!result.recordset.length) {
        return res.status(404).json({
          success: false,
          message: "فترة هامش الربح غير موجودة",
        });
      }

      return res.status(200).json({
        success: true,
        message: "تم تعديل فترة هامش الربح",
        margin: result.recordset[0],
      });
    } catch (error) {
      return sendError(res, error, "حدث خطأ أثناء تعديل هامش الربح");
    }
  },

  /* ------------------------------------------------------------------------ */
  /* DELETE /margins/:id                                                      */
  /* ------------------------------------------------------------------------ */

  async deleteMargin(req, res) {
    try {
      const pool = await retailPoolPromise;
      const id = Number(req.params.id);

      if (!Number.isInteger(id) || id <= 0) {
        return res.status(400).json({
          success: false,
          message: "معرّف فترة هامش الربح غير صحيح",
        });
      }

      const result = await pool
        .request()
        .input("Id", sql.BigInt, id)
        .query(`
          DELETE FROM dbo.ProductProfitMargins
          OUTPUT
            DELETED.Id AS id,
            DELETED.ProductId AS productId,
            DELETED.SellingCategory AS sellingCategory
          WHERE Id = @Id;
        `);

      if (!result.recordset.length) {
        return res.status(404).json({
          success: false,
          message: "فترة هامش الربح غير موجودة",
        });
      }

      return res.status(200).json({
        success: true,
        message: "تم حذف فترة هامش الربح",
        margin: result.recordset[0],
      });
    } catch (error) {
      return sendError(res, error, "حدث خطأ أثناء حذف هامش الربح");
    }
  },

  /* ------------------------------------------------------------------------ */
  /* GET /history                                                             */
  /* ------------------------------------------------------------------------ */

  async getMarginHistory(req, res) {
    try {
      const pool = await retailPoolPromise;
      const request = pool.request();

      let where = "WHERE 1 = 1";

      if (req.query.productId) {
        request.input("ProductId", sql.BigInt, req.query.productId);
        where += " AND pm.ProductId = @ProductId";
      }

      if (req.query.category) {
        request.input(
          "SellingCategory",
          sql.NVarChar(100),
          toText(req.query.category),
        );

        where += " AND pm.SellingCategory = @SellingCategory";
      }

      const result = await request.query(`
        SELECT
          pm.Id AS id,
          pm.ProductId AS productId,
          cp.ProductName AS productName,
          cp.ProductCode AS productCode,
          cp.Itemean AS itemean,
          cp.Barcode AS barcode,
          pm.ProfitMargin AS profitMargin,
          pm.SellingCategory AS sellingCategory,
          pm.StartDate AS startDate,
          pm.EndDate AS endDate,
          pm.CreatedBy AS createdBy,
          pm.CreatedAt AS createdAt
        FROM dbo.ProductProfitMargins pm
        INNER JOIN dbo.CostProducts cp
          ON cp.Id = pm.ProductId
        ${where}
        ORDER BY
          pm.StartDate DESC,
          pm.CreatedAt DESC,
          cp.ProductName,
          pm.SellingCategory;
      `);

      return res.status(200).json({
        success: true,
        history: result.recordset,
      });
    } catch (error) {
      return sendError(res, error, "حدث خطأ أثناء جلب سجل هوامش الربح");
    }
  },

  /* ------------------------------------------------------------------------ */
  /* GET /categories                                                          */
  /* ------------------------------------------------------------------------ */

  async getCategories(req, res) {
    return res.status(200).json({
      success: true,
      categories: SELLING_CATEGORIES,
    });
  },
};

export default sellingPricesController;
