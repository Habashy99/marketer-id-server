
import {
  retailPoolPromise,
  sql,
} from "../config/db.js";

const SELLING_CATEGORIES = [
  "الإسكندرية",
  "القاهرة",
  "المنصورة",
  "الساحل الشمالي",
  "الغردقة",
  "الجيزة",
  "أسيوط",
];

const EGG_TYPES = ["WHITE", "RED", "BALADI"];

const toText = (value) => String(value ?? "").trim();

const toNumber = (value, fallback = 0) => {
  if (value === null || value === undefined || value === "") return fallback;

  const number = Number(value);

  return Number.isFinite(number) ? number : fallback;
};

const isValidDate = (value) => {
  const text = toText(value);

  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return false;

  const date = new Date(`${text}T00:00:00.000Z`);

  return (
    !Number.isNaN(date.getTime()) &&
    date.toISOString().slice(0, 10) === text
  );
};

const getDate = (value) =>
  isValidDate(value)
    ? toText(value)
    : new Date().toISOString().slice(0, 10);

const getUserCode = (req) => {
  const value = Number(
    req.user?.code ?? req.user?.userCode ?? req.user?.id,
  );

  return Number.isInteger(value) && value > 0 ? value : null;
};

const getMarginValue = (value) => {
  const number = Number(value);

  return Number.isFinite(number) && number >= 0 && number <= 1000
    ? number
    : null;
};

const validateCategory = (value) =>
  SELLING_CATEGORIES.includes(toText(value));

const normalizeEggType = (value) => {
  const type = toText(value).toUpperCase();

  return EGG_TYPES.includes(type) ? type : null;
};

const sendError = (res, error, message) => {
  console.error(`[EggSellingPrices] ${message}`, error);

  return res.status(500).json({
    success: false,
    message,
    error:
      process.env.NODE_ENV === "development"
        ? error.message
        : undefined,
  });
};

// =====================================================
// جلب أسماء الموردين من قاعدة بيانات Retail
// =====================================================

const getRetailSupplierNames = async (supplierIds) => {
  const ids = [
    ...new Set(
      supplierIds
        .map(Number)
        .filter((id) => Number.isInteger(id) && id > 0),
    ),
  ];

  if (!ids.length) return new Map();

  const pool = await retailPoolPromise;
  const request = pool.request();

  const params = ids.map((id, index) => {
    const name = `supplier${index}`;

    request.input(name, sql.Int, id);

    return `@${name}`;
  });

  const result = await request.query(`
    SELECT
      supplierno AS supplierId,
      LTRIM(RTRIM(ISNULL(a_name, N''))) AS supplierName,
      LTRIM(RTRIM(ISNULL(l_name, N''))) AS supplierEnglishName
    FROM dbo.sys_supplier
    WHERE supplierno IN (${params.join(",")});
  `);

  return new Map(
    result.recordset.map((row) => [
      Number(row.supplierId),
      row,
    ]),
  );
};

// =====================================================
// تحديد نوع البيض للمنتج
//
// المنتج الأساسي:
// ExchangeType من CostProducts.
//
// المنتج المصنع:
// نوع البيض من مكونات الوصفة النشطة.
// يشترط أن تكون جميع المكونات من نوع بيض واحد.
// =====================================================

const getProductIdentity = async (transaction, productId) => {
  const result = await new sql.Request(transaction)
    .input("ProductId", sql.BigInt, productId)
    .query(`
      SELECT TOP (1)
        cp.Id AS productId,
        LTRIM(RTRIM(ISNULL(cp.Itemean, ''))) AS itemean,
        LTRIM(RTRIM(ISNULL(cp.Barcode, ''))) AS barcode,
        cp.ProductName AS productName,
        cp.ProductCode AS productCode,
        cp.ProductCategory AS productCategory,

        CASE
          WHEN UPPER(
            LTRIM(RTRIM(ISNULL(cp.ProductCategory, '')))
          ) = 'EGG'
            THEN UPPER(
              LTRIM(RTRIM(ISNULL(cp.ExchangeType, '')))
            )

          WHEN UPPER(
            LTRIM(RTRIM(ISNULL(cp.ProductCategory, '')))
          ) = 'EGG_MANUFACTURED'
            AND ISNULL(recipeEggType.TypeCount, 0) = 1
            THEN recipeEggType.EggType

          ELSE NULL
        END AS eggType

      FROM dbo.CostProducts cp

      OUTER APPLY (
        SELECT TOP (1)
          r.Id AS RecipeId

        FROM dbo.ProductRecipes r

        WHERE r.ProductId = cp.Id
          AND r.IsActive = 1

        ORDER BY
          r.VersionNumber DESC,
          r.Id DESC
      ) activeRecipe

      OUTER APPLY (
        SELECT
          MIN(
            UPPER(
              LTRIM(RTRIM(ISNULL(component.ExchangeType, '')))
            )
          ) AS EggType,

          COUNT(
            DISTINCT UPPER(
              LTRIM(RTRIM(ISNULL(component.ExchangeType, '')))
            )
          ) AS TypeCount

        FROM dbo.ProductRecipeItems ri

        INNER JOIN dbo.CostProducts component
          ON component.Id = ri.ComponentProductId

        WHERE ri.RecipeId = activeRecipe.RecipeId
          AND UPPER(
            LTRIM(RTRIM(ISNULL(component.ProductCategory, '')))
          ) = 'EGG'
          AND LTRIM(
            RTRIM(ISNULL(component.ExchangeType, ''))
          ) <> ''
      ) recipeEggType

      WHERE cp.Id = @ProductId
        AND cp.IsActive = 1
        AND UPPER(
          LTRIM(RTRIM(ISNULL(cp.ProductCategory, '')))
        ) IN ('EGG', 'EGG_MANUFACTURED')

        AND (
          UPPER(
            LTRIM(RTRIM(ISNULL(cp.ProductCategory, '')))
          ) = 'EGG'

          OR (
            UPPER(
              LTRIM(RTRIM(ISNULL(cp.ProductCategory, '')))
            ) = 'EGG_MANUFACTURED'
            AND activeRecipe.RecipeId IS NOT NULL
          )
        );
    `);

  const product = result.recordset[0] || null;

  if (!product) return null;

  product.eggType = normalizeEggType(product.eggType);

  return product;
};

// =====================================================
// خريطة هوامش الربح الفعالة
// =====================================================

const getActiveMarginsMap = async (pool) => {
  const result = await pool.request().query(`
    SELECT
      id,
      Iteamean AS itemean,
      Barcode AS barcode,
      EggType AS eggType,
      SellingCategory AS sellingCategory,
      ProfitMargin AS profitMargin,
      AdditionalAmount AS additionalAmount,
      CreatedAt AS createdAt
    FROM dbo.EggProfitMargins
    WHERE IsActive = 1;
  `);

  const map = new Map();

  for (const row of result.recordset) {
    const key = `${row.itemean}|${row.barcode}|${row.eggType}`;

    if (!map.has(key)) {
      map.set(key, {});
    }

    map.get(key)[row.sellingCategory] = {
      id: row.id,
      profitMargin: Number(row.profitMargin),
      additionalAmount: Number(row.additionalAmount ?? 0),
      createdAt: row.createdAt,
    };
  }

  return map;
};

class EggSellingPricesController {
  // ===================================================
  // فئات البيع
  // ===================================================

  static async getCategories(req, res) {
    return res.json({
      success: true,
      categories: SELLING_CATEGORIES,
    });
  }

  // ===================================================
  // المنتجات الأساسية والمصنعة
  // ===================================================

  static async getProducts(req, res) {
    try {
      const pool = await retailPoolPromise;

      const result = await pool.request().query(`
        SELECT
          cp.Id AS productId,
          cp.ProductCode AS productCode,
          LTRIM(RTRIM(ISNULL(cp.Itemean, ''))) AS itemean,
          LTRIM(RTRIM(ISNULL(cp.Barcode, ''))) AS barcode,
          cp.ProductName AS productName,
          cp.ProductCategory AS productCategory,

          CASE
            WHEN UPPER(
              LTRIM(RTRIM(ISNULL(cp.ProductCategory, '')))
            ) = 'EGG'
              THEN UPPER(
                LTRIM(RTRIM(ISNULL(cp.ExchangeType, '')))
              )

            WHEN UPPER(
              LTRIM(RTRIM(ISNULL(cp.ProductCategory, '')))
            ) = 'EGG_MANUFACTURED'
              AND ISNULL(recipeEggType.TypeCount, 0) = 1
              THEN recipeEggType.EggType

            ELSE NULL
          END AS eggType,

          cp.BaseUnit AS baseUnit,
          cp.IsActive AS isActive,

          activeRecipe.RecipeId AS recipeId

        FROM dbo.CostProducts cp

        OUTER APPLY (
          SELECT TOP (1)
            r.Id AS RecipeId

          FROM dbo.ProductRecipes r

          WHERE r.ProductId = cp.Id
            AND r.IsActive = 1

          ORDER BY
            r.VersionNumber DESC,
            r.Id DESC
        ) activeRecipe

        OUTER APPLY (
          SELECT
            MIN(
              UPPER(
                LTRIM(RTRIM(ISNULL(component.ExchangeType, '')))
              )
            ) AS EggType,

            COUNT(
              DISTINCT UPPER(
                LTRIM(RTRIM(ISNULL(component.ExchangeType, '')))
              )
            ) AS TypeCount

          FROM dbo.ProductRecipeItems ri

          INNER JOIN dbo.CostProducts component
            ON component.Id = ri.ComponentProductId

          WHERE ri.RecipeId = activeRecipe.RecipeId
            AND UPPER(
              LTRIM(RTRIM(ISNULL(component.ProductCategory, '')))
            ) = 'EGG'
            AND LTRIM(
              RTRIM(ISNULL(component.ExchangeType, ''))
            ) <> ''
        ) recipeEggType

        WHERE cp.IsActive = 1

          AND UPPER(
            LTRIM(RTRIM(ISNULL(cp.ProductCategory, '')))
          ) IN ('EGG', 'EGG_MANUFACTURED')

          AND (
            -- المنتج الأساسي
            (
              UPPER(
                LTRIM(RTRIM(ISNULL(cp.ProductCategory, '')))
              ) = 'EGG'

              AND UPPER(
                LTRIM(RTRIM(ISNULL(cp.ExchangeType, '')))
              ) IN ('WHITE', 'RED', 'BALADI')
            )

            OR

            -- المنتج المصنع: يجب أن تكون له وصفة نشطة
            -- ومكوناتها من نوع بيض واحد فقط
            (
              UPPER(
                LTRIM(RTRIM(ISNULL(cp.ProductCategory, '')))
              ) = 'EGG_MANUFACTURED'

              AND activeRecipe.RecipeId IS NOT NULL
              AND ISNULL(recipeEggType.TypeCount, 0) = 1
              AND recipeEggType.EggType IN ('WHITE', 'RED', 'BALADI')
            )
          )

        ORDER BY
          CASE
            WHEN UPPER(
              LTRIM(RTRIM(ISNULL(cp.ProductCategory, '')))
            ) = 'EGG' THEN 1
            ELSE 2
          END,
          cp.ProductName;
      `);

      return res.json({
        success: true,
        products: result.recordset,
      });
    } catch (error) {
      return sendError(res, error, "تعذر جلب منتجات البيض");
    }
  }

  // ===================================================
  // حساب تكاليف وأسعار بيع البيض
  // المنتجات الأساسية فقط
  // ===================================================


static async getProductCosts(req, res) {
  try {
    const pool = await retailPoolPromise;
    const asOfDate = getDate(req.query.date);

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

          CASE
            WHEN UPPER(LTRIM(RTRIM(ISNULL(cp.ProductCategory, '')))) = 'EGG'
              THEN UPPER(LTRIM(RTRIM(ISNULL(cp.ExchangeType, ''))))

            WHEN UPPER(LTRIM(RTRIM(ISNULL(cp.ProductCategory, '')))) = 'EGG_MANUFACTURED'
              AND recipeEggType.TypeCount = 1
              THEN recipeEggType.EggType

            ELSE NULL
          END AS eggType,

          cp.BaseUnit AS baseUnit,

          bestCost.SupplierId AS supplierId,
          bestCost.ExchangeType AS appliedEggType,
          bestCost.ExchangeMarketType AS exchangeMarketType,
          bestCost.ExchangeDate AS exchangeDate,
          bestCost.MarketPrice AS exchangePrice,
          bestCost.Factor AS appliedFactor,
          bestCost.AdditionalAmount AS appliedAdditionalAmount,
          bestCost.CalculationMethod AS calculationMethod,
          bestCost.PriceSource AS priceSource,

          CASE
            WHEN UPPER(LTRIM(RTRIM(ISNULL(cp.ProductCategory, '')))) = 'EGG_MANUFACTURED'
              THEN manufacturingCost.UnitCost
            ELSE bestCost.CostPrice
          END AS highestCost,

          activeRecipe.RecipeId AS recipeId,
          manufacturingCost.TotalCost AS manufacturingTotalCost,
          manufacturingCost.UnitCost AS manufacturingUnitCost,
          manufacturingCost.CreatedAt AS manufacturingCostDate

        FROM dbo.CostProducts cp

        -- أحدث وصفة نشطة للمنتج المصنع
        OUTER APPLY (
          SELECT TOP (1)
            r.Id AS RecipeId,
            r.OutputQuantity

          FROM dbo.ProductRecipes r

          WHERE r.ProductId = cp.Id
            AND r.IsActive = 1

          ORDER BY
            r.VersionNumber DESC,
            r.Id DESC
        ) activeRecipe

        -- استخراج نوع البيض من مكونات الوصفة
        OUTER APPLY (
          SELECT
            MIN(
              UPPER(
                LTRIM(RTRIM(ISNULL(component.ExchangeType, '')))
              )
            ) AS EggType,

            COUNT(
              DISTINCT UPPER(
                LTRIM(RTRIM(ISNULL(component.ExchangeType, '')))
              )
            ) AS TypeCount

          FROM dbo.ProductRecipeItems ri

          INNER JOIN dbo.CostProducts component
            ON component.Id = ri.ComponentProductId

          WHERE ri.RecipeId = activeRecipe.RecipeId
            AND UPPER(
              LTRIM(RTRIM(ISNULL(component.ProductCategory, '')))
            ) = 'EGG'
            AND UPPER(
              LTRIM(RTRIM(ISNULL(component.ExchangeType, '')))
            ) IN ('WHITE', 'RED', 'BALADI')
        ) recipeEggType

        -- أحدث تكلفة محفوظة للوصفة النشطة
        OUTER APPLY (
          SELECT TOP (1)
            h.TotalCost,
            h.UnitCost,
            h.CreatedAt

          FROM dbo.ProductCostHistory h

          WHERE h.ProductId = cp.Id
            AND h.RecipeId = activeRecipe.RecipeId
            AND h.CreatedAt < DATEADD(DAY, 1, @AsOfDate)

          ORDER BY
            h.CreatedAt DESC,
            h.Id DESC
        ) manufacturingCost

        -- حساب تكلفة المنتج الأساسي من الموردين والبورصة
        OUTER APPLY (
          SELECT TOP (1)
            sf.SupplierId,
            sfp.ExchangeType,
            sfp.ExchangeMarketType,
            market.ExchangeDate,
            market.MarketPrice,
            selected.Factor,
            selected.AdditionalAmount,
            selected.CalculationMethod,
            selected.PriceSource,
            selected.CostPrice

          FROM dbo.SupplierFactors sf

          INNER JOIN dbo.SupplierFactorProducts sfp
            ON sfp.SupplierFactorId = sf.Id
           AND sfp.ProductId = cp.Id

          OUTER APPLY (
            SELECT TOP (1)
              h.exchange_date AS ExchangeDate,
              h.price AS MarketPrice

            FROM dbo.EggExchangePriceHistory h

            WHERE LOWER(LTRIM(RTRIM(h.egg_type))) =
                  LOWER(LTRIM(RTRIM(sfp.ExchangeType)))

              AND h.exchange_date <= @AsOfDate

              AND (
                (
                  UPPER(LTRIM(RTRIM(ISNULL(sfp.ExchangeMarketType, '')))) = 'DESERT'
                  AND ISNULL(h.is_average, 0) = 0
                  AND LTRIM(RTRIM(ISNULL(h.exchange_name_snapshot, N''))) = N'صحراوي'
                )

                OR

                (
                  UPPER(LTRIM(RTRIM(ISNULL(sfp.ExchangeMarketType, '')))) = 'AVERAGE'
                  AND ISNULL(h.is_average, 0) = 1
                )

                OR

                (
                  UPPER(LTRIM(RTRIM(ISNULL(sfp.ExchangeMarketType, '')))) = 'CITRO'
                  AND ISNULL(h.is_average, 0) = 0
                  AND LTRIM(RTRIM(ISNULL(h.exchange_name_snapshot, N''))) = N'سيترو'
                )
              )

            ORDER BY
              h.exchange_date DESC,
              h.saved_at DESC,
              h.id DESC
          ) market

          CROSS APPLY (
            SELECT TOP (1)
              candidates.Factor,
              candidates.AdditionalAmount,

              CASE
                WHEN ISNULL(sfp.CalculationMethod, 'AMOUNT_THEN_FACTOR') = 'FACTOR_THEN_AMOUNT'
                  THEN 'FACTOR_THEN_AMOUNT'
                ELSE 'AMOUNT_THEN_FACTOR'
              END AS CalculationMethod,

              candidates.PriceSource,

              CAST(
                ROUND(
                  CASE
                    WHEN ISNULL(sfp.CalculationMethod, 'AMOUNT_THEN_FACTOR') = 'FACTOR_THEN_AMOUNT'
                      THEN market.MarketPrice * candidates.Factor
                           + candidates.AdditionalAmount
                    ELSE
                      (market.MarketPrice + candidates.AdditionalAmount)
                      * candidates.Factor
                  END,
                  4
                ) AS DECIMAL(18,4)
              ) AS CostPrice

            FROM (
              SELECT
                sfp.BaseFactor AS Factor,
                ISNULL(sfp.BaseAdditionalAmount, 0) AS AdditionalAmount,
                N'المعامل الأساسي' AS PriceSource

              UNION ALL

              SELECT
                sfb.Factor,
                ISNULL(sfb.AdditionalAmount, 0),
                CONCAT(N'فرع رقم ', sfb.BranchId)

              FROM dbo.SupplierFactorBranchOverrides sfb

              WHERE sfb.SupplierFactorProductId = sfp.Id
            ) candidates

            WHERE market.MarketPrice > 0
              AND candidates.Factor > 0

            ORDER BY
              CASE
                WHEN ISNULL(sfp.CalculationMethod, 'AMOUNT_THEN_FACTOR') = 'FACTOR_THEN_AMOUNT'
                  THEN market.MarketPrice * candidates.Factor
                       + candidates.AdditionalAmount
                ELSE
                  (market.MarketPrice + candidates.AdditionalAmount)
                  * candidates.Factor
              END DESC
          ) selected

          WHERE sf.StartDate <= @AsOfDate
            AND (
              sf.EndDate IS NULL
              OR sf.EndDate >= @AsOfDate
            )

          ORDER BY
            selected.CostPrice DESC,
            sf.StartDate DESC,
            sf.Id DESC,
            sfp.Id DESC
        ) bestCost

        WHERE cp.IsActive = 1

          AND UPPER(
            LTRIM(RTRIM(ISNULL(cp.ProductCategory, '')))
          ) IN ('EGG', 'EGG_MANUFACTURED')

          AND (
            -- المنتج الأساسي
            (
              UPPER(LTRIM(RTRIM(ISNULL(cp.ProductCategory, '')))) = 'EGG'
              AND UPPER(LTRIM(RTRIM(ISNULL(cp.ExchangeType, ''))))
                  IN ('WHITE', 'RED', 'BALADI')
            )

            OR

            -- المنتج المصنع: وصفة نشطة ونوع بيض واحد وتكلفة محفوظة
            (
              UPPER(LTRIM(RTRIM(ISNULL(cp.ProductCategory, '')))) = 'EGG_MANUFACTURED'
              AND activeRecipe.RecipeId IS NOT NULL
              AND recipeEggType.TypeCount = 1
              AND recipeEggType.EggType IN ('WHITE', 'RED', 'BALADI')
              AND manufacturingCost.UnitCost IS NOT NULL
            )
          )

        ORDER BY
          CASE
            WHEN UPPER(LTRIM(RTRIM(ISNULL(cp.ProductCategory, '')))) = 'EGG'
              THEN 1
            ELSE 2
          END,
          cp.ProductName;
      `);

    // أسماء الموردين من قاعدة Retail
    const supplierIds = result.recordset
      .map((row) => row.supplierId)
      .filter((id) => id !== null);

    const supplierNames = await getRetailSupplierNames(supplierIds);

    // هوامش الربح الفعالة
    const marginsMap = await getActiveMarginsMap(pool);

    // تجهيز المنتجات وأسعار البيع
    const products = result.recordset.map((row) => {
      const key = `${row.itemean}|${row.barcode}|${row.eggType}`;
      const margins = marginsMap.get(key) || {};

      const cost =
        row.highestCost === null
          ? null
          : Number(row.highestCost);

      const isManufactured =
        String(row.productCategory || "").trim().toUpperCase() ===
        "EGG_MANUFACTURED";

      const supplier =
        row.supplierId == null
          ? null
          : supplierNames.get(Number(row.supplierId));

      const sellingPrices = {};

      const categoryData = SELLING_CATEGORIES.map((category) => {
        const margin = margins[category] || null;

        const hasMargin = margin !== null;
        const hasCost = cost !== null;

        const profitMargin = hasMargin
          ? Number(margin.profitMargin)
          : null;

        const additionalAmount = hasMargin
          ? Number(margin.additionalAmount || 0)
          : null;

        const sellingPrice =
          hasCost && hasMargin
            ? Math.round(
                cost * (1 + profitMargin / 100) +
                additionalAmount,
              )
            : null;

        sellingPrices[category] = sellingPrice;

        return {
          category,
          marginId: margin?.id ?? null,
          profitMargin,
          additionalAmount,
          sellingPrice,
          profit:
            sellingPrice === null
              ? null
              : sellingPrice - cost,
          createdAt: margin?.createdAt ?? null,
        };
      });

      return {
        ...row,

        highestCost: cost,

        highestSupplier: supplier
          ? {
              supplierId: Number(row.supplierId),
              supplierName: supplier.supplierName,
              supplierEnglishName: supplier.supplierEnglishName,

              exchangePrice:
                row.exchangePrice === null
                  ? null
                  : Number(row.exchangePrice),

              factor:
                row.appliedFactor === null
                  ? null
                  : Number(row.appliedFactor),

              additionalAmount: Number(
                row.appliedAdditionalAmount || 0,
              ),

              cost,

              priceSource: row.priceSource,
              exchangeDate: row.exchangeDate,
            }
          : null,

        // بيانات تكلفة التصنيع للمنتجات المصنعة
        manufacturingCost: isManufactured
          ? {
              totalCost:
                row.manufacturingTotalCost === null
                  ? null
                  : Number(row.manufacturingTotalCost),
              unitCost:
                row.manufacturingUnitCost === null
                  ? null
                  : Number(row.manufacturingUnitCost),
              costDate: row.manufacturingCostDate,
              recipeId: row.recipeId,
            }
          : null,

        margins,
        sellingPrices,
        categoryData,
      };
    });

    return res.json({
      success: true,
      date: asOfDate,
      categories: SELLING_CATEGORIES,
      products,
    });
  } catch (error) {
    return sendError(
      res,
      error,
      "تعذر حساب تكاليف وأسعار بيع البيض",
    );
  }
}

  // ===================================================
  // هوامش الربح الفعالة
  // ===================================================

  static async getMargins(req, res) {
    try {
      const pool = await retailPoolPromise;
      const request = pool.request();

      let where = "WHERE m.IsActive = 1";

      if (req.query.productId) {
        request.input(
          "ProductId",
          sql.BigInt,
          Number(req.query.productId),
        );

        where += " AND cp.Id = @ProductId";
      }

      if (req.query.category) {
        request.input(
          "SellingCategory",
          sql.NVarChar(100),
          toText(req.query.category),
        );

        where += " AND m.SellingCategory = @SellingCategory";
      }

      const result = await request.query(`
        SELECT
          m.id,
          cp.Id AS productId,
          cp.ProductName AS productName,
          cp.ProductCode AS productCode,
          cp.ProductCategory AS productCategory,
          m.Iteamean AS itemean,
          m.Barcode AS barcode,
          m.EggType AS eggType,
          m.ProfitMargin AS profitMargin,
          m.AdditionalAmount AS additionalAmount,
          m.SellingCategory AS sellingCategory,
          m.IsActive AS isActive,
          m.CreatedAt AS createdAt,
          m.UpdatedAt AS updatedAt

        FROM dbo.EggProfitMargins m

        OUTER APPLY (
          SELECT TOP (1)
            c.Id,
            c.ProductName,
            c.ProductCode,
            c.ProductCategory

          FROM dbo.CostProducts c

          WHERE LTRIM(RTRIM(ISNULL(c.Itemean, ''))) = m.Iteamean
            AND LTRIM(RTRIM(ISNULL(c.Barcode, ''))) = m.Barcode
            AND UPPER(
              LTRIM(
                RTRIM(
                  ISNULL(c.ProductCategory, '')
                )
              )
            ) IN ('EGG', 'EGG_MANUFACTURED')

          ORDER BY
            c.IsActive DESC,
            CASE
              WHEN UPPER(
                LTRIM(RTRIM(ISNULL(c.ProductCategory, '')))
              ) = 'EGG_MANUFACTURED' THEN 1
              ELSE 2
            END,
            c.Id DESC
        ) cp

        ${where}

        ORDER BY
          cp.ProductName,
          m.SellingCategory,
          m.CreatedAt DESC;
      `);

      return res.json({
        success: true,
        margins: result.recordset,
      });
    } catch (error) {
      return sendError(
        res,
        error,
        "تعذر جلب هوامش ربح البيض",
      );
    }
  }

  // ===================================================
  // إنشاء إصدارات جديدة لهوامش الربح
  // ===================================================

  static async createMargins(req, res) {
    let transaction;

    try {
      const pool = await retailPoolPromise;

      const productId = Number(req.body?.productId);
      const createdBy = getUserCode(req);

      const margins = Array.isArray(req.body?.margins)
        ? req.body.margins
        : [];

      if (!Number.isInteger(productId) || productId <= 0) {
        return res.status(400).json({
          success: false,
          message: "اختر منتجًا صحيحًا.",
        });
      }

      if (!margins.length) {
        return res.status(400).json({
          success: false,
          message: "أدخل هامش ربح واحدًا على الأقل.",
        });
      }

      const normalized = margins.map((item) => ({
        sellingCategory: toText(item.sellingCategory),
        profitMargin: getMarginValue(item.profitMargin),
        additionalAmount: toNumber(item.additionalAmount, 0),
      }));

      if (
        normalized.some(
          (item) =>
            !validateCategory(item.sellingCategory) ||
            item.profitMargin === null ||
            item.additionalAmount < 0,
        )
      ) {
        return res.status(400).json({
          success: false,
          message: "راجع فئات البيع ونسب الربح والمبالغ الإضافية.",
        });
      }

      if (
        new Set(
          normalized.map((item) => item.sellingCategory),
        ).size !== normalized.length
      ) {
        return res.status(400).json({
          success: false,
          message: "لا يمكن تكرار فئة البيع في نفس الطلب.",
        });
      }

      transaction = new sql.Transaction(pool);

      await transaction.begin();

      const product = await getProductIdentity(
        transaction,
        productId,
      );

      if (!product) {
        throw new Error(
          "المنتج غير موجود أو غير نشط أو لا يحتوي على وصفة بيض صالحة.",
        );
      }

      if (!product.itemean || !product.barcode) {
        throw new Error(
          "المنتج لا يحتوي على كود صنف وباركود صالحين.",
        );
      }

      // نوع المنتج الأساسي من ExchangeType.
      // نوع المنتج المصنع من مكونات الوصفة النشطة.
      const eggType = normalizeEggType(
        product.eggType || req.body?.eggType,
      );

      if (!eggType) {
        throw new Error(
          "تعذر تحديد نوع البيض. تأكد من أن مكونات الوصفة النشطة تتبع نوع بيض واحدًا فقط.",
        );
      }

      const inserted = [];

      for (const margin of normalized) {
        const request = new sql.Request(transaction);

        request
          .input("Iteamean", sql.NVarChar(100), product.itemean)
          .input("Barcode", sql.NVarChar(100), product.barcode)
          .input("EggType", sql.NVarChar(20), eggType)
          .input(
            "SellingCategory",
            sql.NVarChar(100),
            margin.sellingCategory,
          )
          .input(
            "ProfitMargin",
            sql.Decimal(9, 4),
            margin.profitMargin,
          )
          .input(
            "AdditionalAmount",
            sql.Decimal(18, 4),
            margin.additionalAmount,
          )
          .input("UserCode", sql.Int, createdBy);

        // تعطيل الإصدار السابق مع الاحتفاظ به في التاريخ

        await request.query(`
          DECLARE @ClosedMargins TABLE
          (
            id BIGINT,
            Iteamean NVARCHAR(100),
            Barcode NVARCHAR(100),
            EggType NVARCHAR(20),
            SellingCategory NVARCHAR(100),
            ProfitMargin DECIMAL(9,4),
            AdditionalAmount DECIMAL(18,4),
            IsActive BIT
          );

          UPDATE dbo.EggProfitMargins WITH (UPDLOCK, HOLDLOCK)

          SET
            IsActive = 0,
            UpdatedByUserCode = @UserCode,
            UpdatedAt = SYSDATETIME()

          OUTPUT
            INSERTED.id,
            INSERTED.Iteamean,
            INSERTED.Barcode,
            INSERTED.EggType,
            INSERTED.SellingCategory,
            INSERTED.ProfitMargin,
            INSERTED.AdditionalAmount,
            INSERTED.IsActive

          INTO @ClosedMargins

          WHERE Iteamean = @Iteamean
            AND Barcode = @Barcode
            AND EggType = @EggType
            AND SellingCategory = @SellingCategory
            AND IsActive = 1;

          INSERT INTO dbo.EggProfitMarginsHistory
          (
            MarginId,
            Iteamean,
            Barcode,
            EggType,
            SellingCategory,
            ProfitMargin,
            AdditionalAmount,
            IsActive,
            ActionType,
            ChangedByUserCode,
            ChangedAt
          )

          SELECT
            id,
            Iteamean,
            Barcode,
            EggType,
            SellingCategory,
            ProfitMargin,
            AdditionalAmount,
            IsActive,
            'UPDATE',
            @UserCode,
            SYSDATETIME()

          FROM @ClosedMargins;
        `);

        const insertResult = await new sql.Request(transaction)
          .input("Iteamean", sql.NVarChar(100), product.itemean)
          .input("Barcode", sql.NVarChar(100), product.barcode)
          .input("EggType", sql.NVarChar(20), eggType)
          .input(
            "SellingCategory",
            sql.NVarChar(100),
            margin.sellingCategory,
          )
          .input(
            "ProfitMargin",
            sql.Decimal(9, 4),
            margin.profitMargin,
          )
          .input(
            "AdditionalAmount",
            sql.Decimal(18, 4),
            margin.additionalAmount,
          )
          .input("UserCode", sql.Int, createdBy)
          .query(`
            INSERT INTO dbo.EggProfitMargins
            (
              Iteamean,
              Barcode,
              EggType,
              SellingCategory,
              ProfitMargin,
              AdditionalAmount,
              IsActive,
              CreatedByUserCode,
              CreatedAt
            )

            OUTPUT
              INSERTED.id AS id,
              INSERTED.Iteamean AS itemean,
              INSERTED.Barcode AS barcode,
              INSERTED.EggType AS eggType,
              INSERTED.SellingCategory AS sellingCategory,
              INSERTED.ProfitMargin AS profitMargin,
              INSERTED.AdditionalAmount AS additionalAmount,
              INSERTED.IsActive AS isActive,
              INSERTED.CreatedAt AS createdAt

            VALUES
            (
              @Iteamean,
              @Barcode,
              @EggType,
              @SellingCategory,
              @ProfitMargin,
              @AdditionalAmount,
              1,
              @UserCode,
              SYSDATETIME()
            );
          `);

        inserted.push(insertResult.recordset[0]);
      }

      // تسجيل إنشاء كل إصدار جديد في سجل التاريخ

      for (const row of inserted.filter(Boolean)) {
        await new sql.Request(transaction)
          .input("MarginId", sql.BigInt, row.id)
          .input("UserCode", sql.Int, createdBy)
          .query(`
            INSERT INTO dbo.EggProfitMarginsHistory
            (
              MarginId,
              Iteamean,
              Barcode,
              EggType,
              SellingCategory,
              ProfitMargin,
              AdditionalAmount,
              IsActive,
              ActionType,
              ChangedByUserCode,
              ChangedAt
            )

            SELECT
              id,
              Iteamean,
              Barcode,
              EggType,
              SellingCategory,
              ProfitMargin,
              AdditionalAmount,
              IsActive,
              'CREATE',
              @UserCode,
              SYSDATETIME()

            FROM dbo.EggProfitMargins

            WHERE id = @MarginId;
          `);
      }

      await transaction.commit();

      return res.status(201).json({
        success: true,
        message: "تم إنشاء إصدارات هوامش الربح بنجاح.",
        margins: inserted,
      });
    } catch (error) {
      if (transaction) {
        try {
          await transaction.rollback();
        } catch {}
      }

      if (error.number === 2601 || error.number === 2627) {
        return res.status(409).json({
          success: false,
          message:
            "يوجد إصدار فعال آخر لهذا الصنف والمنطقة. أعد تحميل البيانات وحاول مرة أخرى.",
        });
      }

      return sendError(
        res,
        error,
        error.message || "تعذر إنشاء هوامش ربح البيض",
      );
    }
  }

  // ===================================================
  // تعديل هامش ربح فعال
  // ===================================================

  static async updateMargin(req, res) {
    let transaction;

    try {
      const id = Number(req.params.id);

      const profitMargin = getMarginValue(
        req.body?.profitMargin,
      );

      const additionalAmount = toNumber(
        req.body?.additionalAmount,
        0,
      );

      const updatedBy = getUserCode(req);

      if (
        !Number.isInteger(id) ||
        id <= 0 ||
        profitMargin === null ||
        additionalAmount < 0
      ) {
        return res.status(400).json({
          success: false,
          message:
            "رقم السجل أو نسبة الربح أو المبلغ الإضافي غير صحيح.",
        });
      }

      const pool = await retailPoolPromise;

      transaction = new sql.Transaction(pool);

      await transaction.begin();

      const current = await new sql.Request(transaction)
        .input("Id", sql.BigInt, id)
        .query(`
          SELECT *
          FROM dbo.EggProfitMargins WITH (UPDLOCK, HOLDLOCK)
          WHERE id = @Id
            AND IsActive = 1;
        `);

      if (!current.recordset.length) {
        throw new Error(
          "سجل هامش الربح غير موجود أو لم يعد فعالًا.",
        );
      }

      const updated = await new sql.Request(transaction)
        .input("Id", sql.BigInt, id)
        .input(
          "ProfitMargin",
          sql.Decimal(9, 4),
          profitMargin,
        )
        .input(
          "AdditionalAmount",
          sql.Decimal(18, 4),
          additionalAmount,
        )
        .input("UserCode", sql.Int, updatedBy)
        .query(`
          UPDATE dbo.EggProfitMargins

          SET
            ProfitMargin = @ProfitMargin,
            AdditionalAmount = @AdditionalAmount,
            UpdatedByUserCode = @UserCode,
            UpdatedAt = SYSDATETIME()

          OUTPUT
            INSERTED.id AS id,
            INSERTED.Iteamean AS itemean,
            INSERTED.Barcode AS barcode,
            INSERTED.EggType AS eggType,
            INSERTED.SellingCategory AS sellingCategory,
            INSERTED.ProfitMargin AS profitMargin,
            INSERTED.AdditionalAmount AS additionalAmount,
            INSERTED.IsActive AS isActive,
            INSERTED.UpdatedAt AS updatedAt

          WHERE id = @Id;
        `);

      await new sql.Request(transaction)
        .input("Id", sql.BigInt, id)
        .input("UserCode", sql.Int, updatedBy)
        .query(`
          INSERT INTO dbo.EggProfitMarginsHistory
          (
            MarginId,
            Iteamean,
            Barcode,
            EggType,
            SellingCategory,
            ProfitMargin,
            AdditionalAmount,
            IsActive,
            ActionType,
            ChangedByUserCode,
            ChangedAt
          )

          SELECT
            id,
            Iteamean,
            Barcode,
            EggType,
            SellingCategory,
            ProfitMargin,
            AdditionalAmount,
            IsActive,
            'UPDATE',
            @UserCode,
            SYSDATETIME()

          FROM dbo.EggProfitMargins

          WHERE id = @Id;
        `);

      await transaction.commit();

      return res.json({
        success: true,
        message: "تم تعديل هامش الربح.",
        margin: updated.recordset[0],
      });
    } catch (error) {
      if (transaction) {
        try {
          await transaction.rollback();
        } catch {}
      }

      return sendError(
        res,
        error,
        error.message || "تعذر تعديل هامش الربح",
      );
    }
  }

  // ===================================================
  // تعطيل هامش ربح
  // ===================================================

  static async deleteMargin(req, res) {
    let transaction;

    try {
      const id = Number(req.params.id);

      if (!Number.isInteger(id) || id <= 0) {
        return res.status(400).json({
          success: false,
          message: "رقم سجل هامش الربح غير صحيح.",
        });
      }

      const pool = await retailPoolPromise;

      transaction = new sql.Transaction(pool);

      await transaction.begin();

      const request = new sql.Request(transaction)
        .input("Id", sql.BigInt, id)
        .input("UserCode", sql.Int, getUserCode(req));

      const result = await request.query(`
        DECLARE @Deactivated TABLE
        (
          id BIGINT,
          Iteamean NVARCHAR(100),
          Barcode NVARCHAR(100),
          EggType NVARCHAR(20),
          SellingCategory NVARCHAR(100),
          ProfitMargin DECIMAL(9,4),
          AdditionalAmount DECIMAL(18,4),
          IsActive BIT
        );

        UPDATE dbo.EggProfitMargins

        SET
          IsActive = 0,
          UpdatedByUserCode = @UserCode,
          UpdatedAt = SYSDATETIME()

        OUTPUT
          INSERTED.id,
          INSERTED.Iteamean,
          INSERTED.Barcode,
          INSERTED.EggType,
          INSERTED.SellingCategory,
          INSERTED.ProfitMargin,
          INSERTED.AdditionalAmount,
          INSERTED.IsActive

        INTO @Deactivated

        WHERE id = @Id
          AND IsActive = 1;

        INSERT INTO dbo.EggProfitMarginsHistory
        (
          MarginId,
          Iteamean,
          Barcode,
          EggType,
          SellingCategory,
          ProfitMargin,
          AdditionalAmount,
          IsActive,
          ActionType,
          ChangedByUserCode,
          ChangedAt
        )

        SELECT
          id,
          Iteamean,
          Barcode,
          EggType,
          SellingCategory,
          ProfitMargin,
          AdditionalAmount,
          IsActive,
          'DELETE',
          @UserCode,
          SYSDATETIME()

        FROM @Deactivated;

        SELECT id FROM @Deactivated;
      `);

      if (!result.recordset.length) {
        throw new Error(
          "سجل هامش الربح غير موجود أو غير فعال.",
        );
      }

      await transaction.commit();

      return res.json({
        success: true,
        message: "تم تعطيل هامش الربح مع الاحتفاظ بسجله التاريخي.",
      });
    } catch (error) {
      if (transaction) {
        try {
          await transaction.rollback();
        } catch {}
      }

      return sendError(
        res,
        error,
        error.message || "تعذر حذف هامش الربح",
      );
    }
  }

  // ===================================================
  // سجل تاريخ هوامش الربح
  // ===================================================

  static async getMarginHistory(req, res) {
    try {
      const pool = await retailPoolPromise;
      const request = pool.request();

      let where = "WHERE 1 = 1";

      if (req.query.category) {
        request.input(
          "SellingCategory",
          sql.NVarChar(100),
          toText(req.query.category),
        );

        where += " AND h.SellingCategory = @SellingCategory";
      }

      if (req.query.productId) {
        request.input(
          "ProductId",
          sql.BigInt,
          Number(req.query.productId),
        );

        where += " AND cp.Id = @ProductId";
      }

      if (req.query.date) {
        const date = getDate(req.query.date);

        request.input("ChangedDate", sql.Date, date);

        where += " AND CAST(h.ChangedAt AS DATE) = @ChangedDate";
      }

      const result = await request.query(`
        SELECT
          h.id AS historyId,
          h.MarginId AS marginId,
          h.Iteamean AS itemean,
          h.Barcode AS barcode,
          h.EggType AS eggType,
          h.SellingCategory AS sellingCategory,
          h.ProfitMargin AS profitMargin,
          h.AdditionalAmount AS additionalAmount,
          h.IsActive AS isActive,
          h.ActionType AS actionType,
          h.ChangedByUserCode AS changedByUserCode,
          h.ChangedAt AS changedAt,

          cp.Id AS productId,
          cp.ProductName AS productName,
          cp.ProductCode AS productCode,
          cp.ProductCategory AS productCategory

        FROM dbo.EggProfitMarginsHistory h

        OUTER APPLY (
          SELECT TOP (1)
            c.Id,
            c.ProductName,
            c.ProductCode,
            c.ProductCategory

          FROM dbo.CostProducts c

          WHERE LTRIM(RTRIM(ISNULL(c.Itemean, ''))) = h.Iteamean
            AND LTRIM(RTRIM(ISNULL(c.Barcode, ''))) = h.Barcode
            AND UPPER(
              LTRIM(
                RTRIM(
                  ISNULL(c.ProductCategory, '')
                )
              )
            ) IN ('EGG', 'EGG_MANUFACTURED')

          ORDER BY
            c.IsActive DESC,
            c.Id DESC
        ) cp

        ${where}

        ORDER BY
          h.ChangedAt DESC,
          h.id DESC;
      `);

      return res.json({
        success: true,
        history: result.recordset,
      });
    } catch (error) {
      return sendError(
        res,
        error,
        "تعذر جلب سجل تغييرات هوامش البيض",
      );
    }
  }
}

export default EggSellingPricesController;