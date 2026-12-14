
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
  console.error(`[PizzaSellingPrices] ${message}`, error);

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

            -- ProductCurrentCosts.TotalCost يحتوي بالفعل على الخامات
            -- والتعبئة والخدمة؛ لا نضيف أي مبلغ مرة أخرى هنا.
            currentCost.TotalCost AS totalCost,
            currentCost.OutputQuantity AS outputQuantity,
            currentCost.UnitCost AS unitCost,
            currentCost.EffectiveDate AS costEffectiveDate,
            currentCost.RecipeId AS recipeId,
            ISNULL(recipe.ServiceAmount, 0) AS serviceAmount,
            ISNULL(recipe.PackagingCostPerKg, 0) AS packagingCost,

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
            INNER JOIN dbo.ProductRecipes pizzaRecipe
              ON pizzaRecipe.Id = pcc.RecipeId
             AND LOWER(LTRIM(RTRIM(ISNULL(pizzaRecipe.ManufacturingType, '')))) = 'pizza'
            WHERE pcc.ProductId = cp.Id
              AND pcc.EffectiveDate <= @AsOfDate
            ORDER BY pcc.EffectiveDate DESC, pcc.Id DESC
          ) currentCost

          LEFT JOIN dbo.ProductRecipes recipe
            ON recipe.Id = currentCost.RecipeId

          WHERE cp.IsActive = 1
            AND EXISTS (
              SELECT 1
              FROM dbo.ProductRecipes pizzaRecipe
              WHERE pizzaRecipe.ProductId = cp.Id
                AND LOWER(LTRIM(RTRIM(ISNULL(pizzaRecipe.ManufacturingType, '')))) = 'pizza'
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

      /*
       * البيتزا تعتمد على تكلفة التصنيع المسجلة في ProductCurrentCosts فقط.
       * لا يتم جلب أسعار البورصة أو الموردين أو المعامل أو أي تكلفة إضافية.
       */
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
            cp.BaseUnit AS baseUnit,

            currentCost.UnitCost AS rawManufacturingUnitCost,
            currentCost.TotalCost AS rawManufacturingTotalCost,
            currentCost.OutputQuantity AS manufacturingOutputQuantity,
            currentCost.EffectiveDate AS costEffectiveDate,
            currentCost.RecipeId AS recipeId,
            ISNULL(recipe.ServiceAmount, 0) AS serviceAmount,
            ISNULL(recipe.PackagingCostPerKg, 0) AS packagingCost,
            recipe.VersionNumber AS recipeVersion,
            recipe.OutputUnit AS recipeOutputUnit

          FROM dbo.CostProducts cp

          OUTER APPLY (
            SELECT TOP (1)
              pcc.UnitCost,
              pcc.TotalCost,
              pcc.OutputQuantity,
              pcc.EffectiveDate,
              pcc.RecipeId
            FROM dbo.ProductCurrentCosts pcc
            INNER JOIN dbo.ProductRecipes pizzaRecipe
              ON pizzaRecipe.Id = pcc.RecipeId
             AND LOWER(LTRIM(RTRIM(ISNULL(pizzaRecipe.ManufacturingType, '')))) = 'pizza'
            WHERE pcc.ProductId = cp.Id
              AND pcc.EffectiveDate <= @AsOfDate
            ORDER BY pcc.EffectiveDate DESC, pcc.Id DESC
          ) currentCost

          LEFT JOIN dbo.ProductRecipes recipe
            ON recipe.Id = currentCost.RecipeId

          WHERE cp.IsActive = 1
            AND EXISTS (
              SELECT 1
              FROM dbo.ProductRecipes pizzaRecipe
              WHERE pizzaRecipe.ProductId = cp.Id
                AND LOWER(LTRIM(RTRIM(ISNULL(pizzaRecipe.ManufacturingType, '')))) = 'pizza'
            )

          ORDER BY cp.ProductName;
        `);

      const products = result.recordset.map((row) => {
        const rawUnitCost =
          row.rawManufacturingUnitCost === null ||
          row.rawManufacturingUnitCost === undefined
            ? null
            : Number(row.rawManufacturingUnitCost);

        const serviceAmount = toNumber(row.serviceAmount, 0);
        const packagingCost = toNumber(row.packagingCost, 0);

        // إجمالي ProductCurrentCosts.TotalCost محفوظ بالفعل شاملًا
        // الخامات + التعبئة مرة واحدة + الخدمة مرة واحدة.
        // لا نضيف الخدمة أو التعبئة مرة أخرى، ولا نحول الإجمالي إلى تكلفة كيلو.
        const manufacturingTotalCost =
          row.rawManufacturingTotalCost === null ||
          row.rawManufacturingTotalCost === undefined
            ? null
            : toNumber(row.rawManufacturingTotalCost);

        const manufacturingCost = manufacturingTotalCost;

        return {
          productId: Number(row.productId),
          productCode: row.productCode,
          itemean: row.itemean,
          barcode: row.barcode,
          productName: row.productName,
          productCategory: row.productCategory,
          baseUnit: row.baseUnit,

          // لا توجد بيانات بورصة أو موردين في تسعير البيتزا.
          exchange: null,
          suppliers: [],
          highestSupplier: null,

          manufacturing:
            manufacturingCost === null
              ? null
              : {
                  // تكلفة الوحدة للتفاصيل فقط؛ أساس هامش الربح هو totalCost.
                  unitCost: rawUnitCost,
                  rawUnitCost,
                  serviceAmount,
                  packagingCost,
                  totalCost: manufacturingTotalCost,
                  outputQuantity: row.manufacturingOutputQuantity,
                  effectiveDate: row.costEffectiveDate,
                  recipeId: row.recipeId,
                  recipeVersion: row.recipeVersion,
                  outputUnit: row.recipeOutputUnit,
                },

          // أساس هامش الربح هو إجمالي تكلفة التصنيع، وليس تكلفة الكيلو.
          highestCost: manufacturingTotalCost,
          rawManufacturingCost: rawUnitCost,
          rawManufacturingTotalCost:
            row.rawManufacturingTotalCost === null ||
            row.rawManufacturingTotalCost === undefined
              ? null
              : toNumber(row.rawManufacturingTotalCost),
          manufacturingTotalCost,
          serviceAmount,
          packagingCost,
          costEffectiveDate: row.costEffectiveDate,
          recipeId: row.recipeId,
        };
      });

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
          FROM dbo.ProductProfitMargins pm
          WHERE EXISTS (
              SELECT 1
              FROM dbo.ProductRecipes pizzaRecipe
              WHERE pizzaRecipe.ProductId = pm.ProductId
                AND LOWER(LTRIM(RTRIM(ISNULL(pizzaRecipe.ManufacturingType, '')))) = 'pizza'
            )
            AND StartDate <= @AsOfDate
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

          // يتم حساب هامش الربح وسعر البيع على التكلفة المقربة بالفعل.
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
          AND EXISTS (
            SELECT 1
            FROM dbo.ProductRecipes pizzaRecipe
            WHERE pizzaRecipe.ProductId = cp.Id
              AND LOWER(LTRIM(RTRIM(ISNULL(pizzaRecipe.ManufacturingType, '')))) = 'pizza'
          )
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
          SELECT TOP (1) cp.Id
          FROM dbo.CostProducts cp
          WHERE cp.Id = @ProductId
            AND EXISTS (
              SELECT 1
              FROM dbo.ProductRecipes pizzaRecipe
              WHERE pizzaRecipe.ProductId = cp.Id
                AND LOWER(LTRIM(RTRIM(ISNULL(pizzaRecipe.ManufacturingType, '')))) = 'pizza'
            );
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
          console.error("[PizzaSellingPrices] Rollback Error:", rollbackError);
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
          UPDATE pm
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
          FROM dbo.ProductProfitMargins pm
          WHERE pm.Id = @Id
            AND EXISTS (
              SELECT 1
              FROM dbo.ProductRecipes pizzaRecipe
              WHERE pizzaRecipe.ProductId = pm.ProductId
                AND LOWER(LTRIM(RTRIM(ISNULL(pizzaRecipe.ManufacturingType, '')))) = 'pizza'
            );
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
          DELETE pm
          OUTPUT
            DELETED.Id AS id,
            DELETED.ProductId AS productId,
            DELETED.SellingCategory AS sellingCategory
          FROM dbo.ProductProfitMargins pm
          WHERE pm.Id = @Id
            AND EXISTS (
              SELECT 1
              FROM dbo.ProductRecipes pizzaRecipe
              WHERE pizzaRecipe.ProductId = pm.ProductId
                AND LOWER(LTRIM(RTRIM(ISNULL(pizzaRecipe.ManufacturingType, '')))) = 'pizza'
            );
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
          AND EXISTS (
            SELECT 1
            FROM dbo.ProductRecipes pizzaRecipe
            WHERE pizzaRecipe.ProductId = cp.Id
              AND LOWER(LTRIM(RTRIM(ISNULL(pizzaRecipe.ManufacturingType, '')))) = 'pizza'
          )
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
