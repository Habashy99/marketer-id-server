
import { retailPoolPromise, sql } from "../config/db.js";

const EPSILON = 0.0005;

const toNumber = (value, fallback = 0) => {
  if (value === null || value === undefined || value === "") {
    return fallback;
  }

  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
};

const toText = (value) => String(value ?? "").trim();

const dateOnly = (value) => {
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  return String(value ?? "").slice(0, 10);
};

const nearlyEqual = (a, b) =>
  Math.abs(toNumber(a) - toNumber(b)) < EPSILON;

const roundTo = (value, digits = 3) => {
  const factor = 10 ** digits;
  return Math.round((toNumber(value) + Number.EPSILON) * factor) / factor;
};

const getRequest = (transaction) => new sql.Request(transaction);

/* -------------------------------------------------------------------------- */
/* Units                                                                      */
/* -------------------------------------------------------------------------- */

const WEIGHT_UNITS = {
  جرام: 1,
  جم: 1,
  غرام: 1,
  g: 1,
  gram: 1,
  grams: 1,

  كيلو: 1000,
  كيلوجرام: 1000,
  كجم: 1000,
  kg: 1000,
  kilogram: 1000,
  kilograms: 1000,
};

const VOLUME_UNITS = {
  مل: 1,
  مليلتر: 1,
  ملي: 1,
  ml: 1,
  milliliter: 1,
  milliliters: 1,

  لتر: 1000,
  l: 1000,
  liter: 1000,
  liters: 1000,
};

const COUNT_UNITS = {
  قطعة: 1,
  قطع: 1,
  حبة: 1,
  حبات: 1,
  وحدة: 1,
  وحدات: 1,
  piece: 1,
  pieces: 1,
};

const normalizeUnit = (unit) => {
  const value = toText(unit).toLowerCase();

  if (WEIGHT_UNITS[value] !== undefined) {
    return { type: "weight", factor: WEIGHT_UNITS[value] };
  }

  if (VOLUME_UNITS[value] !== undefined) {
    return { type: "volume", factor: VOLUME_UNITS[value] };
  }

  if (COUNT_UNITS[value] !== undefined) {
    return { type: "piece", factor: COUNT_UNITS[value] };
  }

  return null;
};

/**
 * تحويل كمية إلى وحدة مستهدفة من نفس النوع.
 *
 * مثال:
 * 2 كيلو -> 2000 جرام
 * 500 مل -> 0.5 لتر
 */
const convertQuantity = (quantity, fromUnit, toUnit) => {
  const amount = toNumber(quantity);

  if (amount <= 0) return 0;

  const from = normalizeUnit(fromUnit);
  const to = normalizeUnit(toUnit);

  if (!from || !to || from.type !== to.type) {
    throw new Error(
      `لا يمكن تحويل الوحدة ${fromUnit || "غير محددة"} إلى ${
        toUnit || "غير محددة"
      }`,
    );
  }

  return (amount * from.factor) / to.factor;
};

/**
 * تحويل كمية الاستخدام إلى كيلوجرام.
 */
const quantityToKg = (quantity, unit) => {
  const normalized = normalizeUnit(unit);

  if (!normalized || normalized.type !== "weight") {
    return null;
  }

  return (toNumber(quantity) * normalized.factor) / 1000;
};

/* -------------------------------------------------------------------------- */
/* Recipe Ingredient Cost                                                     */
/* -------------------------------------------------------------------------- */

/**
 * حساب تكلفة المكوّن من بيانات العبوة المحفوظة في ProductRecipeItems.
 *
 * لا يتم اعتبار سعر العبوة سعرًا للكيلو أو الجرام مباشرة.
 */
function calculatePackageIngredientCost(ingredient) {
  const price = toNumber(ingredient.unitPrice);
  const quantity = toNumber(ingredient.quantity);

  const calculationType = toText(ingredient.calculationType).toLowerCase();

  if (price <= 0 || quantity <= 0) {
    return null;
  }

  /* ------------------------------------------------------------------------ */
  /* Weight                                                                   */
  /* ------------------------------------------------------------------------ */

  if (calculationType === "weight") {
    const packageSize = toNumber(ingredient.packageSize);

    const packageUnit = normalizeUnit(ingredient.packageUnit);
    const usageUnit = normalizeUnit(ingredient.unit);

    if (
      packageSize <= 0 ||
      !packageUnit ||
      !usageUnit ||
      packageUnit.type !== "weight" ||
      usageUnit.type !== "weight"
    ) {
      return null;
    }

    const packageBaseQuantity = packageSize * packageUnit.factor;
    const usageBaseQuantity = quantity * usageUnit.factor;

    if (packageBaseQuantity <= 0) return null;

    return (price / packageBaseQuantity) * usageBaseQuantity;
  }

  /* ------------------------------------------------------------------------ */
  /* Volume                                                                   */
  /* ------------------------------------------------------------------------ */

  if (calculationType === "volume") {
    const packageSize = toNumber(ingredient.packageSize);

    const packageUnit = normalizeUnit(ingredient.packageUnit);
    const usageUnit = normalizeUnit(ingredient.unit);

    if (
      packageSize <= 0 ||
      !packageUnit ||
      !usageUnit ||
      packageUnit.type !== "volume" ||
      usageUnit.type !== "volume"
    ) {
      return null;
    }

    const packageBaseQuantity = packageSize * packageUnit.factor;
    const usageBaseQuantity = quantity * usageUnit.factor;

    if (packageBaseQuantity <= 0) return null;

    return (price / packageBaseQuantity) * usageBaseQuantity;
  }

  /* ------------------------------------------------------------------------ */
  /* Pieces                                                                   */
  /* ------------------------------------------------------------------------ */

  if (calculationType === "piece") {
    const packagePieces = toNumber(ingredient.packagePieces);

    if (packagePieces <= 0) return null;

    const pieceMode = toText(ingredient.pieceMode).toLowerCase();

    /* حساب الاستخدام بالعدد */
    if (pieceMode === "count") {
      const usageUnit = normalizeUnit(ingredient.unit);

      if (!usageUnit || usageUnit.type !== "piece") {
        return null;
      }

      return (price / packagePieces) * quantity;
    }

    /* حساب الاستخدام بالوزن */
    if (pieceMode === "weight") {
      const pieceWeight = toNumber(ingredient.pieceWeight);

      const pieceWeightUnit = normalizeUnit(ingredient.pieceWeightUnit);
      const usageUnit = normalizeUnit(ingredient.unit);

      if (
        pieceWeight <= 0 ||
        !pieceWeightUnit ||
        !usageUnit ||
        pieceWeightUnit.type !== "weight" ||
        usageUnit.type !== "weight"
      ) {
        return null;
      }

      const totalPackageWeight =
        packagePieces * pieceWeight * pieceWeightUnit.factor;

      const usedWeight = quantity * usageUnit.factor;

      if (totalPackageWeight <= 0) return null;

      return (price / totalPackageWeight) * usedWeight;
    }

    return null;
  }

  return null;
}

/**
 * تحديد تكلفة سطر الوصفة.
 *
 * الأولوية:
 * 1. تكلفة الاستخدام المحفوظة في TotalCost.
 * 2. حساب التكلفة من بيانات العبوة.
 *
 * هذه الأولوية خاصة بالمكونات الخام الثابتة فقط.
 */
function getSavedIngredientCost(ingredient) {
  const savedCost = toNumber(ingredient.totalCost);

  if (savedCost > 0) {
    return savedCost;
  }

  const calculatedCost = calculatePackageIngredientCost(ingredient);

  if (
    calculatedCost !== null &&
    Number.isFinite(calculatedCost) &&
    calculatedCost > 0
  ) {
    return calculatedCost;
  }

  return null;
}

/**
 * الحصول على كمية المكوّن بوحدة تكلفة المنتج الأساسية.
 *
 * مثال:
 * تكلفة المنتج الأساسي محسوبة لكل كيلو.
 * الكمية المستخدمة 500 جرام.
 * الكمية التي تدخل في الحساب = 0.5 كيلو.
 */
function getIngredientQuantityInBaseUnit(ingredient) {
  const quantityKg = toNumber(ingredient.quantityKg);

  const baseUnit = toText(ingredient.baseUnit);
  const unit = toText(ingredient.unit);

  const base = normalizeUnit(baseUnit);
  const usage = normalizeUnit(unit);

  if (base && usage && base.type === usage.type) {
    return convertQuantity(
      ingredient.quantity,
      unit,
      baseUnit,
    );
  }

  if (quantityKg > 0 && base?.type === "weight") {
    return convertQuantity(quantityKg, "كيلو", baseUnit);
  }

  throw new Error(
    `لا يمكن مطابقة وحدة الاستخدام (${unit}) مع وحدة المنتج الأساسية (${baseUnit}) للمكون: ${ingredient.productName}`,
  );
}

/* -------------------------------------------------------------------------- */
/* Supplier Product Costs                                                    */
/* -------------------------------------------------------------------------- */

/**
 * يحفظ التكلفة الحالية لكل مورد بشكل مستقل.
 *
 * SupplierProductCosts:
 * صف واحد لكل ProductId + SupplierId.
 *
 * SupplierProductCostHistory:
 * سجل جديد فقط عند تغير التكلفة الفعلية.
 *
 * معادلة التكلفة:
 * (سعر البورصة + المبلغ الإضافي للمورد) × أعلى معامل
 */
async function saveSupplierProductCosts(
  transaction,
  {
    productId,
    supplierFactors,
    exchangeId,
    exchangePrice,
    effectiveDate,
  },
) {
  for (const supplier of supplierFactors) {
    const supplierId = Number(supplier.SupplierId);
    const highestFactor = toNumber(supplier.HighestFactor);
    const additionalAmount = toNumber(supplier.AdditionalAmount, 0);

    const costPrice = roundTo(
      (exchangePrice + additionalAmount) * highestFactor,
      3,
    );

    if (
      !Number.isSafeInteger(supplierId) ||
      supplierId <= 0 ||
      !Number.isFinite(highestFactor) ||
      highestFactor <= 0 ||
      !Number.isFinite(additionalAmount) ||
      additionalAmount < 0 ||
      !Number.isFinite(costPrice) ||
      costPrice <= 0
    ) {
      throw new Error(
        `بيانات تكلفة المورد غير صحيحة للمنتج رقم ${productId}`,
      );
    }

    const currentResult = await getRequest(transaction)
      .input("productId", sql.BigInt, productId)
      .input("supplierId", sql.Int, supplierId)
      .query(`
        SELECT TOP (1)
          Id,
          ExchangeId,
          ExchangePrice,
          HighestFactor,
          CostPrice,
          EffectiveDate
        FROM dbo.SupplierProductCosts WITH (UPDLOCK, HOLDLOCK)
        WHERE ProductId = @productId
          AND SupplierId = @supplierId;
      `);

    const current = currentResult.recordset[0] || null;

    const previousCost = current
      ? toNumber(current.CostPrice)
      : null;

    const costChanged =
      !current || roundTo(previousCost, 3) !== costPrice;

    let changeReason = "NEW_EXCHANGE";

    if (current) {
      const exchangeChanged =
        Number(current.ExchangeId) !== Number(exchangeId) ||
        roundTo(current.ExchangePrice, 3) !==
          roundTo(exchangePrice, 3);

      changeReason = exchangeChanged
        ? "NEW_EXCHANGE"
        : "FACTOR_CHANGED";
    }

    if (costChanged) {
      await getRequest(transaction)
        .input("productId", sql.BigInt, productId)
        .input("supplierId", sql.Int, supplierId)
        .input("exchangeId", sql.BigInt, exchangeId)
        .input(
          "exchangePrice",
          sql.Decimal(18, 3),
          roundTo(exchangePrice, 3),
        )
        .input(
          "highestFactor",
          sql.Decimal(18, 6),
          highestFactor,
        )
        .input(
          "previousCost",
          sql.Decimal(18, 3),
          previousCost,
        )
        .input("newCost", sql.Decimal(18, 3), costPrice)
        .input("effectiveDate", sql.Date, effectiveDate)
        .input(
          "changeReason",
          sql.VarChar(30),
          changeReason,
        )
        .query(`
          INSERT INTO dbo.SupplierProductCostHistory (
            ProductId,
            SupplierId,
            ExchangeId,
            ExchangePrice,
            HighestFactor,
            PreviousCost,
            NewCost,
            EffectiveDate,
            ChangeReason,
            CreatedBy
          )
          VALUES (
            @productId,
            @supplierId,
            @exchangeId,
            @exchangePrice,
            @highestFactor,
            @previousCost,
            @newCost,
            @effectiveDate,
            @changeReason,
            NULL
          );
        `);
    }

    if (current) {
      await getRequest(transaction)
        .input("id", sql.BigInt, current.Id)
        .input("exchangeId", sql.BigInt, exchangeId)
        .input(
          "exchangePrice",
          sql.Decimal(18, 3),
          roundTo(exchangePrice, 3),
        )
        .input(
          "highestFactor",
          sql.Decimal(18, 6),
          highestFactor,
        )
        .input("costPrice", sql.Decimal(18, 3), costPrice)
        .input("effectiveDate", sql.Date, effectiveDate)
        .query(`
          UPDATE dbo.SupplierProductCosts
          SET
            ExchangeId = @exchangeId,
            ExchangePrice = @exchangePrice,
            HighestFactor = @highestFactor,
            CostPrice = @costPrice,
            EffectiveDate = @effectiveDate,
            UpdatedAt = SYSDATETIME()
          WHERE Id = @id;
        `);
    } else {
      await getRequest(transaction)
        .input("productId", sql.BigInt, productId)
        .input("supplierId", sql.Int, supplierId)
        .input("exchangeId", sql.BigInt, exchangeId)
        .input(
          "exchangePrice",
          sql.Decimal(18, 3),
          roundTo(exchangePrice, 3),
        )
        .input(
          "highestFactor",
          sql.Decimal(18, 6),
          highestFactor,
        )
        .input("costPrice", sql.Decimal(18, 3), costPrice)
        .input("effectiveDate", sql.Date, effectiveDate)
        .query(`
          INSERT INTO dbo.SupplierProductCosts (
            ProductId,
            SupplierId,
            ExchangeId,
            ExchangePrice,
            HighestFactor,
            CostPrice,
            EffectiveDate
          )
          VALUES (
            @productId,
            @supplierId,
            @exchangeId,
            @exchangePrice,
            @highestFactor,
            @costPrice,
            @effectiveDate
          );
        `);
    }
  }
}

/* -------------------------------------------------------------------------- */
/* Main Recalculation                                                         */
/* -------------------------------------------------------------------------- */

export async function recalculateExchangeCosts(exchangeId) {
  const numericExchangeId = Number(exchangeId);

  if (
    !Number.isSafeInteger(numericExchangeId) ||
    numericExchangeId <= 0
  ) {
    throw new Error("رقم البورصة غير صحيح لإعادة حساب التكاليف");
  }

  const pool = await retailPoolPromise;
  const transaction = new sql.Transaction(pool);

  await transaction.begin();

  try {
    /* ---------------------------------------------------------------------- */
    /* 1. Validate triggering exchange                                        */
    /* ---------------------------------------------------------------------- */

    const triggerResult = await getRequest(transaction)
      .input("exchangeId", sql.BigInt, numericExchangeId)
      .query(`
        SELECT Id
        FROM dbo.DailyExchanges
        WHERE Id = @exchangeId;
      `);

    if (!triggerResult.recordset.length) {
      throw new Error("البورصة غير موجودة لإعادة حساب التكاليف");
    }

    /* ---------------------------------------------------------------------- */
    /* 2. Get latest exchange                                                  */
    /* ---------------------------------------------------------------------- */

    const latestExchangeResult = await getRequest(transaction)
      .query(`
        SELECT TOP (1)
          Id,
          ExchangeDate,
          WhitePrice,
          BaladiPrice
        FROM dbo.DailyExchanges
        ORDER BY ExchangeDate DESC, Id DESC;
      `);

    const exchange = latestExchangeResult.recordset[0];

    if (!exchange) {
      throw new Error("لا توجد بورصة مسجلة لإعادة حساب التكاليف");
    }

    const effectiveDate = dateOnly(exchange.ExchangeDate);
    const sourceExchangeId = Number(exchange.Id);

    const whitePrice = toNumber(exchange.WhitePrice);
    const baladiPrice = toNumber(exchange.BaladiPrice);

    if (whitePrice <= 0 && baladiPrice <= 0) {
      throw new Error("أسعار البورصة الأخيرة غير صحيحة");
    }

    /* ---------------------------------------------------------------------- */
    /* 3. Get active poultry products                                          */
    /* ---------------------------------------------------------------------- */

    const poultryResult = await getRequest(transaction)
      .input("effectiveDate", sql.Date, effectiveDate)
      .query(`
        WITH LatestProductExchange AS (
          SELECT
            dep.ProductId,
            dep.ExchangeType,
            ROW_NUMBER() OVER (
              PARTITION BY dep.ProductId
              ORDER BY
                dx.ExchangeDate DESC,
                dx.Id DESC,
                dep.Id DESC
            ) AS rn
          FROM dbo.DailyExchangeProducts dep
          INNER JOIN dbo.DailyExchanges dx
            ON dx.Id = dep.ExchangeId
          WHERE dx.ExchangeDate <= @effectiveDate
        )
        SELECT
          cp.Id AS ProductId,
          cp.ProductName,
          cp.BaseUnit,
          lpe.ExchangeType
        FROM dbo.CostProducts cp
        INNER JOIN LatestProductExchange lpe
          ON lpe.ProductId = cp.Id
         AND lpe.rn = 1
        WHERE cp.ProductCategory = 'POULTRY'
          AND cp.IsActive = 1
        ORDER BY cp.Id;
      `);

    const calculatedCosts = new Map();
    const poultryIds = [];
    const skippedProducts = [];

    /* ---------------------------------------------------------------------- */
    /* 4. Recalculate poultry products                                         */
    /* ---------------------------------------------------------------------- */

    for (const product of poultryResult.recordset) {
      const productId = Number(product.ProductId);

      const exchangeType = String(
        product.ExchangeType || "WHITE",
      )
        .trim()
        .toUpperCase();

      if (
        exchangeType !== "WHITE" &&
        exchangeType !== "BALADI"
      ) {
        throw new Error(
          `نوع البورصة غير صحيح للمنتج: ${product.ProductName}`,
        );
      }

      const exchangePrice =
        exchangeType === "BALADI"
          ? baladiPrice
          : whitePrice;

      if (
        !Number.isFinite(exchangePrice) ||
        exchangePrice <= 0
      ) {
        throw new Error(
          `سعر بورصة ${exchangeType} غير صحيح للمنتج: ${product.ProductName}`,
        );
      }

      /* -------------------------------------------------------------------- */
      /* Active supplier factors                                              */
      /* -------------------------------------------------------------------- */

      const factorResult = await getRequest(transaction)
        .input("productId", sql.BigInt, productId)
        .input("effectiveDate", sql.Date, effectiveDate)
        .query(`
          SELECT
            sf.SupplierId,
            COALESCE(sf.AdditionalAmount, 0) AS AdditionalAmount,
            sfp.Id AS FactorProductId,
            COALESCE(
              NULLIF(sfp.HighestFactor, 0),
              sfp.BaseFactor
            ) AS DefaultFactor,
            MAX(sfo.Factor) AS HighestBranchFactor
          FROM dbo.CostProductSuppliers cps
          INNER JOIN dbo.SupplierFactors sf
            ON sf.SupplierId = cps.SupplierId
           AND sf.StartDate <= @effectiveDate
           AND (
             sf.EndDate IS NULL
             OR sf.EndDate >= @effectiveDate
           )
          INNER JOIN dbo.SupplierFactorProducts sfp
            ON sfp.SupplierFactorId = sf.Id
           AND sfp.ProductId = cps.ProductId
          LEFT JOIN dbo.SupplierFactorBranchOverrides sfo
            ON sfo.SupplierFactorProductId = sfp.Id
          WHERE cps.ProductId = @productId
            AND cps.IsActive = 1
          GROUP BY
            sf.SupplierId,
            sf.AdditionalAmount,
            sfp.Id,
            sfp.BaseFactor,
            sfp.HighestFactor;
        `);

      if (!factorResult.recordset.length) {
        skippedProducts.push({
          productId,
          productName: product.ProductName,
          reason: "NO_ACTIVE_SUPPLIER_FACTOR",
          message: "لا يوجد معامل مورد فعال لهذا المنتج حتى الآن",
        });

        console.warn(
          `Skipping cost recalculation for product ${productId}: ${product.ProductName} - no active supplier factor`,
        );

        continue;
      }

      const supplierFactors = factorResult.recordset.map(
        (row) => {
          const defaultFactor = toNumber(row.DefaultFactor);
          const branchFactor = toNumber(
            row.HighestBranchFactor,
          );

          const additionalAmount = toNumber(
            row.AdditionalAmount,
            0,
          );

          if (
            !Number.isFinite(additionalAmount) ||
            additionalAmount < 0
          ) {
            throw new Error(
              `المبلغ الإضافي غير صحيح للمورد رقم ${row.SupplierId}`,
            );
          }

          return {
            SupplierId: Number(row.SupplierId),

            HighestFactor: Math.max(
              defaultFactor,
              branchFactor,
            ),

            AdditionalAmount: additionalAmount,
          };
        },
      );

      /* -------------------------------------------------------------------- */
      /* Validate supplier factors                                            */
      /* -------------------------------------------------------------------- */

      for (const supplier of supplierFactors) {
        if (
          !Number.isFinite(supplier.HighestFactor) ||
          supplier.HighestFactor <= 0
        ) {
          throw new Error(
            `معامل المورد غير صحيح للمنتج: ${product.ProductName}`,
          );
        }
      }

      /* -------------------------------------------------------------------- */
      /* Calculate actual cost for every supplier                             */
      /* -------------------------------------------------------------------- */

      const supplierCosts = supplierFactors.map(
        (supplier) => ({
          ...supplier,

          CostPrice: roundTo(
            (exchangePrice + supplier.AdditionalAmount) *
              supplier.HighestFactor,
            3,
          ),
        }),
      );

      if (
        supplierCosts.some(
          (supplier) =>
            !Number.isFinite(supplier.CostPrice) ||
            supplier.CostPrice <= 0,
        )
      ) {
        throw new Error(
          `تعذر حساب تكلفة المورد للمنتج: ${product.ProductName}`,
        );
      }

      /*
       * التكلفة الأساسية للمنتج تكون أعلى تكلفة فعلية بين الموردين.
       *
       * لا نستخدم أعلى معامل فقط؛ لأن كل مورد قد يكون له
       * مبلغ إضافي مختلف.
       */
      const unitCost = Math.max(
        ...supplierCosts.map(
          (supplier) => supplier.CostPrice,
        ),
      );

      if (
        !Number.isFinite(unitCost) ||
        unitCost <= 0
      ) {
        throw new Error(
          `تعذر حساب تكلفة المنتج: ${product.ProductName}`,
        );
      }

      /* -------------------------------------------------------------------- */
      /* Save individual supplier costs                                       */
      /* -------------------------------------------------------------------- */

      await saveSupplierProductCosts(transaction, {
        productId,
        supplierFactors: supplierCosts,
        exchangeId: sourceExchangeId,
        exchangePrice,
        effectiveDate,
      });

      /* -------------------------------------------------------------------- */
      /* Save main poultry product cost                                       */
      /* -------------------------------------------------------------------- */

      const costRecord = {
        productId,
        recipeId: null,
        totalCost: unitCost,
        outputQuantity: 1,
        outputUnit: product.BaseUnit,
        unitCost,
        effectiveDate,
        changeReason: "COMPONENT_COST_CHANGED",
        calculationItems: [],
      };

      await saveEffectiveCost(transaction, costRecord);

      calculatedCosts.set(productId, costRecord);
      poultryIds.push(productId);
    }

    /* ---------------------------------------------------------------------- */
    /* 5. Discover dependent manufactured products                            */
    /* ---------------------------------------------------------------------- */

    const affectedProducts = new Map();
    const queue = [...poultryIds];
    const discoveredComponents = new Set(poultryIds);

    while (queue.length) {
      const componentId = queue.shift();

      const dependentsResult = await getRequest(transaction)
        .input("componentId", sql.BigInt, componentId)
        .input("effectiveDate", sql.Date, effectiveDate)
        .query(`
          SELECT
            cp.Id AS ProductId,
            cp.ProductName,
            cp.BaseUnit,
            recipe.Id AS RecipeId,
            recipe.OutputQuantity,
            recipe.OutputUnit
          FROM dbo.ProductRecipeItems ri
          INNER JOIN dbo.ProductRecipes recipe
            ON recipe.Id = ri.RecipeId
           AND recipe.IsActive = 1
           AND recipe.EffectiveDate <= @effectiveDate
          INNER JOIN dbo.CostProducts cp
            ON cp.Id = recipe.ProductId
           AND cp.ProductCategory = 'MANUFACTURED'
           AND cp.IsActive = 1
          WHERE ri.ComponentProductId = @componentId
            AND recipe.Id = (
              SELECT TOP (1) latestRecipe.Id
              FROM dbo.ProductRecipes latestRecipe
              WHERE latestRecipe.ProductId = cp.Id
                AND latestRecipe.IsActive = 1
                AND latestRecipe.EffectiveDate <= @effectiveDate
              ORDER BY
                latestRecipe.EffectiveDate DESC,
                latestRecipe.VersionNumber DESC,
                latestRecipe.Id DESC
            );
        `);

      for (const row of dependentsResult.recordset) {
        const productId = Number(row.ProductId);

        if (!affectedProducts.has(productId)) {
          affectedProducts.set(productId, {
            productId,
            productName: row.ProductName,
            baseUnit: row.BaseUnit,
            recipeId: Number(row.RecipeId),
            outputQuantity: toNumber(row.OutputQuantity),
            outputUnit: row.OutputUnit,
          });
        }

        if (!discoveredComponents.has(productId)) {
          discoveredComponents.add(productId);
          queue.push(productId);
        }
      }
    }

    /* ---------------------------------------------------------------------- */
    /* 6. Load recipe ingredients                                              */
    /* ---------------------------------------------------------------------- */

    for (const product of affectedProducts.values()) {
      const recipeResult = await getRequest(transaction)
        .input("recipeId", sql.BigInt, product.recipeId)
        .query(`
          SELECT
            ri.ComponentProductId,
            ri.Quantity,
            ri.Unit,
            ri.SupplierId,

            ri.CalculationType,
            ri.PackageSize,
            ri.PackageUnit,
            ri.UnitPrice,
            ri.PieceMode,
            ri.PackagePieces,
            ri.PieceWeight,
            ri.PieceWeightUnit,
            ri.QuantityKg,
            ri.TotalCost,
            ri.PriceSource,
            ri.CostDate,
            ri.IsPoultry,

            component.ProductName,
            component.ProductCategory,
            component.BaseUnit

          FROM dbo.ProductRecipeItems ri
          INNER JOIN dbo.CostProducts component
            ON component.Id = ri.ComponentProductId
          WHERE ri.RecipeId = @recipeId
          ORDER BY ri.SortOrder, ri.Id;
        `);

      product.ingredients = recipeResult.recordset.map(
        (row) => ({
          componentProductId: Number(
            row.ComponentProductId,
          ),

          quantity: toNumber(row.Quantity),
          unit: row.Unit,

          supplierId:
            row.SupplierId == null
              ? null
              : Number(row.SupplierId),

          calculationType: row.CalculationType,
          packageSize: row.PackageSize,
          packageUnit: row.PackageUnit,
          unitPrice: row.UnitPrice,

          pieceMode: row.PieceMode,
          packagePieces: row.PackagePieces,
          pieceWeight: row.PieceWeight,
          pieceWeightUnit: row.PieceWeightUnit,

          quantityKg: row.QuantityKg,
          totalCost: row.TotalCost,

          priceSource: row.PriceSource,
          costDate: row.CostDate,
          isPoultry: row.IsPoultry,

          productName: row.ProductName,
          productCategory: row.ProductCategory,
          baseUnit: row.BaseUnit,
        }),
      );

      if (!product.ingredients.length) {
        throw new Error(
          `الوصفة ${product.recipeId} لا تحتوي على مكونات`,
        );
      }

      if (product.outputQuantity <= 0) {
        throw new Error(
          `كمية الإنتاج غير صحيحة للمنتج: ${product.productName}`,
        );
      }
    }

    /* ---------------------------------------------------------------------- */
    /* 7. Calculate manufactured products in dependency order                  */
    /* ---------------------------------------------------------------------- */

    const pending = new Set(affectedProducts.keys());
    const completed = new Set();

    let manufacturedCount = 0;

    while (pending.size) {
      let progressed = false;

      for (const productId of [...pending]) {
        const product = affectedProducts.get(productId);

        const waitingForAffectedComponent =
          product.ingredients.some(
            (ingredient) =>
              affectedProducts.has(
                ingredient.componentProductId,
              ) &&
              !completed.has(
                ingredient.componentProductId,
              ),
          );

        if (waitingForAffectedComponent) continue;

        let totalCost = 0;
        const calculationItems = [];

        for (const ingredient of product.ingredients) {
          if (ingredient.quantity <= 0) {
            throw new Error(
              `كمية المكون غير صحيحة: ${ingredient.productName}`,
            );
          }

          const componentId =
            ingredient.componentProductId;

          const freshlyCalculated =
            calculatedCosts.get(componentId);

          const isPoultry =
            Boolean(ingredient.isPoultry) ||
            ingredient.productCategory === "POULTRY";

          const isManufactured =
            ingredient.productCategory === "MANUFACTURED";

          let componentUnitCost = 0;
          let lineCost = 0;
          let calculationQuantity = ingredient.quantity;

          /* -------------------------------------------------------------- */
          /* Poultry component                                               */
          /* -------------------------------------------------------------- */

          if (isPoultry) {
            if (freshlyCalculated) {
              componentUnitCost =
                freshlyCalculated.unitCost;
            } else {
              componentUnitCost =
                await getHistoricalUnitCost(
                  transaction,
                  componentId,
                  effectiveDate,
                );
            }

            const kg =
              toNumber(ingredient.quantityKg) > 0
                ? toNumber(ingredient.quantityKg)
                : quantityToKg(
                    ingredient.quantity,
                    ingredient.unit,
                  );

            if (kg === null || kg <= 0) {
              throw new Error(
                `تعذر تحويل كمية الدواجن إلى كيلوجرام: ${ingredient.productName}`,
              );
            }

            calculationQuantity = kg;
            lineCost = componentUnitCost * kg;
          }

          /* -------------------------------------------------------------- */
          /* Manufactured component                                         */
          /* -------------------------------------------------------------- */

          else if (isManufactured) {
            if (freshlyCalculated) {
              componentUnitCost =
                freshlyCalculated.unitCost;
            } else {
              componentUnitCost =
                await getHistoricalUnitCost(
                  transaction,
                  componentId,
                  effectiveDate,
                );
            }

            calculationQuantity =
              getIngredientQuantityInBaseUnit(
                ingredient,
              );

            lineCost =
              componentUnitCost * calculationQuantity;
          }

          /* -------------------------------------------------------------- */
          /* Raw material / fixed package component                         */
          /* -------------------------------------------------------------- */

          else {
            const savedCost =
              getSavedIngredientCost(ingredient);

            if (
              savedCost === null ||
              !Number.isFinite(savedCost) ||
              savedCost <= 0
            ) {
              throw new Error(
                `لا توجد تكلفة محفوظة أو بيانات عبوة مكتملة للمكون: ${ingredient.productName}. راجع بيانات العبوة وسعر الشراء في الوصفة.`,
              );
            }

            lineCost = savedCost;

            /*
             * تكلفة الوحدة هنا هي تكلفة الاستخدام الفعلية
             * لكل وحدة من الكمية المدخلة.
             */
            componentUnitCost =
              lineCost / ingredient.quantity;
          }

          if (
            !Number.isFinite(componentUnitCost) ||
            componentUnitCost <= 0 ||
            !Number.isFinite(lineCost) ||
            lineCost <= 0
          ) {
            throw new Error(
              `تعذر حساب تكلفة المكون: ${ingredient.productName}`,
            );
          }

          totalCost += lineCost;

          calculationItems.push({
            componentProductId: componentId,
            supplierId: ingredient.supplierId,
            quantity: calculationQuantity,
            unit: isPoultry
              ? "كيلو"
              : isManufactured
                ? ingredient.baseUnit
                : ingredient.unit,
            unitCost: componentUnitCost,
            totalCost: lineCost,
          });
        }

        const unitCost =
          totalCost / product.outputQuantity;

        if (
          !Number.isFinite(unitCost) ||
          unitCost <= 0
        ) {
          throw new Error(
            `تعذر حساب تكلفة المنتج المصنع: ${product.productName}`,
          );
        }

        const costRecord = {
          productId,
          recipeId: product.recipeId,
          totalCost,
          outputQuantity: product.outputQuantity,
          outputUnit: product.outputUnit,
          unitCost,
          effectiveDate,
          changeReason: "COMPONENT_COST_CHANGED",
          calculationItems,
        };

        await saveEffectiveCost(
          transaction,
          costRecord,
        );

        calculatedCosts.set(productId, costRecord);

        pending.delete(productId);
        completed.add(productId);

        manufacturedCount += 1;
        progressed = true;
      }

      if (!progressed) {
        const names = [...pending]
          .map(
            (id) =>
              affectedProducts.get(id)?.productName ||
              String(id),
          )
          .join("، ");

        throw new Error(
          `تعذر ترتيب الوصفات بسبب اعتماد دائري بين المنتجات: ${names}`,
        );
      }
    }

    /* ---------------------------------------------------------------------- */
    /* 8. Commit                                                               */
    /* ---------------------------------------------------------------------- */

    await transaction.commit();

    return {
      success: true,

      exchangeId: numericExchangeId,
      sourceExchangeId,
      effectiveDate,

      poultryCount: poultryIds.length,
      manufacturedCount,

      skippedPoultryCount: skippedProducts.length,
      skippedProducts,

      recalculatedProductIds: [
        ...calculatedCosts.keys(),
      ],

      packedCount: 0,
      packedRecalculation:
        "غير منفذ لعدم توفر معادلة تكلفة المنتجات المعبأة في الخدمة الحالية",
    };
  } catch (error) {
    try {
      await transaction.rollback();
    } catch (rollbackError) {
      console.error(
        "Exchange cost recalculation rollback:",
        rollbackError,
      );
    }

    throw error;
  }
}

/* -------------------------------------------------------------------------- */
/* Historical Cost                                                            */
/* -------------------------------------------------------------------------- */

/**
 * إرجاع آخر تكلفة معروفة في التاريخ المطلوب أو قبله.
 */
async function getHistoricalUnitCost(
  transaction,
  productId,
  effectiveDate,
) {
  const result = await getRequest(transaction)
    .input("productId", sql.BigInt, productId)
    .input("effectiveDate", sql.Date, effectiveDate)
    .query(`
      SELECT TOP (1)
        UnitCost
      FROM dbo.ProductCostHistory
      WHERE ProductId = @productId
        AND EffectiveDate <= @effectiveDate
      ORDER BY EffectiveDate DESC, Id DESC;
    `);

  if (result.recordset.length) {
    return toNumber(result.recordset[0].UnitCost);
  }

  const currentResult = await getRequest(transaction)
    .input("productId", sql.BigInt, productId)
    .input("effectiveDate", sql.Date, effectiveDate)
    .query(`
      SELECT TOP (1)
        UnitCost
      FROM dbo.ProductCurrentCosts
      WHERE ProductId = @productId
        AND EffectiveDate <= @effectiveDate
      ORDER BY EffectiveDate DESC, Id DESC;
    `);

  return toNumber(
    currentResult.recordset[0]?.UnitCost,
  );
}

/* -------------------------------------------------------------------------- */
/* Save Effective Cost                                                        */
/* -------------------------------------------------------------------------- */

/**
 * حفظ أو تحديث سجل تكلفة المنتج.
 *
 * ProfitMargin = 0
 * SellingPrice = UnitCost
 *
 * أسعار البيع الفعلية يتم حسابها في sellingPricesController.
 */
async function saveEffectiveCost(transaction, data) {
  const {
    productId,
    recipeId,
    totalCost,
    outputQuantity,
    unitCost,
    effectiveDate,
    changeReason,
    calculationItems,
  } = data;

  /* ------------------------------------------------------------------------ */
  /* Previous effective cost                                                  */
  /* ------------------------------------------------------------------------ */

  const previousResult = await getRequest(transaction)
    .input("productId", sql.BigInt, productId)
    .input("effectiveDate", sql.Date, effectiveDate)
    .query(`
      SELECT TOP (1)
        UnitCost,
        SellingPrice
      FROM dbo.ProductCostHistory
      WHERE ProductId = @productId
        AND EffectiveDate < @effectiveDate
      ORDER BY EffectiveDate DESC, Id DESC;
    `);

  const previous =
    previousResult.recordset[0] || null;

  /* ------------------------------------------------------------------------ */
  /* Find existing history row                                                */
  /* ------------------------------------------------------------------------ */

  const sameDateResult = await getRequest(transaction)
    .input("productId", sql.BigInt, productId)
    .input("effectiveDate", sql.Date, effectiveDate)
    .input(
      "changeReason",
      sql.VarChar(50),
      changeReason,
    )
    .query(`
      SELECT TOP (1)
        Id,
        RecipeId,
        TotalCost,
        OutputQuantity,
        UnitCost
      FROM dbo.ProductCostHistory WITH (UPDLOCK, HOLDLOCK)
      WHERE ProductId = @productId
        AND EffectiveDate = @effectiveDate
        AND ChangeReason = @changeReason
      ORDER BY Id DESC;
    `);

  const existingHistory =
    sameDateResult.recordset[0] || null;

  const valuesUnchanged =
    existingHistory &&
    Number(existingHistory.RecipeId || 0) ===
      Number(recipeId || 0) &&
    nearlyEqual(existingHistory.TotalCost, totalCost) &&
    nearlyEqual(
      existingHistory.OutputQuantity,
      outputQuantity,
    ) &&
    nearlyEqual(existingHistory.UnitCost, unitCost);

  /* ------------------------------------------------------------------------ */
  /* Insert or update history                                                 */
  /* ------------------------------------------------------------------------ */

  if (!valuesUnchanged) {
    let historyId;

    if (existingHistory) {
      historyId = Number(existingHistory.Id);

      await getRequest(transaction)
        .input("historyId", sql.BigInt, historyId)
        .input("recipeId", sql.BigInt, recipeId)
        .input(
          "totalCost",
          sql.Decimal(18, 3),
          totalCost,
        )
        .input(
          "outputQuantity",
          sql.Decimal(18, 3),
          outputQuantity,
        )
        .input(
          "unitCost",
          sql.Decimal(18, 3),
          unitCost,
        )
        .input(
          "previousUnitCost",
          sql.Decimal(18, 3),
          previous?.UnitCost ?? null,
        )
        .input(
          "previousSellingPrice",
          sql.Decimal(18, 3),
          previous?.SellingPrice ?? null,
        )
        .query(`
          UPDATE dbo.ProductCostHistory
          SET
            RecipeId = @recipeId,
            TotalCost = @totalCost,
            OutputQuantity = @outputQuantity,
            UnitCost = @unitCost,
            ProfitMargin = 0,
            SellingPrice = @unitCost,
            PreviousUnitCost = @previousUnitCost,
            PreviousSellingPrice = @previousSellingPrice
          WHERE Id = @historyId;
        `);

      await getRequest(transaction)
        .input("historyId", sql.BigInt, historyId)
        .query(`
          DELETE FROM dbo.ProductCostCalculationItems
          WHERE ProductCostHistoryId = @historyId;
        `);
    } else {
      const historyResult = await getRequest(transaction)
        .input("productId", sql.BigInt, productId)
        .input("recipeId", sql.BigInt, recipeId)
        .input(
          "totalCost",
          sql.Decimal(18, 3),
          totalCost,
        )
        .input(
          "outputQuantity",
          sql.Decimal(18, 3),
          outputQuantity,
        )
        .input(
          "unitCost",
          sql.Decimal(18, 3),
          unitCost,
        )
        .input(
          "previousUnitCost",
          sql.Decimal(18, 3),
          previous?.UnitCost ?? null,
        )
        .input(
          "previousSellingPrice",
          sql.Decimal(18, 3),
          previous?.SellingPrice ?? null,
        )
        .input("effectiveDate", sql.Date, effectiveDate)
        .input(
          "changeReason",
          sql.VarChar(50),
          changeReason,
        )
        .query(`
          INSERT INTO dbo.ProductCostHistory (
            ProductId,
            RecipeId,
            TotalCost,
            OutputQuantity,
            UnitCost,
            ProfitMargin,
            SellingPrice,
            PreviousUnitCost,
            PreviousSellingPrice,
            EffectiveDate,
            ChangeReason
          )
          OUTPUT INSERTED.Id
          VALUES (
            @productId,
            @recipeId,
            @totalCost,
            @outputQuantity,
            @unitCost,
            0,
            @unitCost,
            @previousUnitCost,
            @previousSellingPrice,
            @effectiveDate,
            @changeReason
          );
        `);

      historyId = Number(
        historyResult.recordset[0].Id,
      );
    }

    /* ---------------------------------------------------------------------- */
    /* Save calculation details                                                */
    /* ---------------------------------------------------------------------- */

    for (const item of calculationItems || []) {
      await getRequest(transaction)
        .input(
          "historyId",
          sql.BigInt,
          historyId,
        )
        .input(
          "componentProductId",
          sql.BigInt,
          item.componentProductId,
        )
        .input(
          "supplierId",
          sql.Int,
          item.supplierId,
        )
        .input(
          "quantity",
          sql.Decimal(18, 6),
          item.quantity,
        )
        .input(
          "unit",
          sql.VarChar(20),
          item.unit,
        )
        .input(
          "unitCost",
          sql.Decimal(18, 3),
          item.unitCost,
        )
        .input(
          "totalCost",
          sql.Decimal(18, 3),
          item.totalCost,
        )
        .query(`
          INSERT INTO dbo.ProductCostCalculationItems (
            ProductCostHistoryId,
            ComponentProductId,
            SupplierId,
            Quantity,
            Unit,
            ComponentUnitCost,
            TotalComponentCost
          )
          VALUES (
            @historyId,
            @componentProductId,
            @supplierId,
            @quantity,
            @unit,
            @unitCost,
            @totalCost
          );
        `);
    }
  }

  /* ------------------------------------------------------------------------ */
  /* Update current cost snapshot                                              */
  /* ------------------------------------------------------------------------ */

  const currentResult = await getRequest(transaction)
    .input("productId", sql.BigInt, productId)
    .query(`
      SELECT TOP (1)
        Id,
        RecipeId,
        TotalCost,
        OutputQuantity,
        UnitCost,
        EffectiveDate
      FROM dbo.ProductCurrentCosts WITH (UPDLOCK, HOLDLOCK)
      WHERE ProductId = @productId
      ORDER BY EffectiveDate DESC, Id DESC;
    `);

  const current =
    currentResult.recordset[0] || null;

  const currentDate = current
    ? dateOnly(current.EffectiveDate)
    : null;

  // لا نرجع بتاريخ التكلفة الحالية إلى الوراء.
  if (current && currentDate > effectiveDate) {
    return;
  }

  const currentUnchanged =
    current &&
    currentDate === effectiveDate &&
    Number(current.RecipeId || 0) ===
      Number(recipeId || 0) &&
    nearlyEqual(current.TotalCost, totalCost) &&
    nearlyEqual(
      current.OutputQuantity,
      outputQuantity,
    ) &&
    nearlyEqual(current.UnitCost, unitCost);

  if (currentUnchanged) return;

  if (current) {
    await getRequest(transaction)
      .input("id", sql.BigInt, current.Id)
      .input("recipeId", sql.BigInt, recipeId)
      .input(
        "totalCost",
        sql.Decimal(18, 3),
        totalCost,
      )
      .input(
        "outputQuantity",
        sql.Decimal(18, 3),
        outputQuantity,
      )
      .input(
        "unitCost",
        sql.Decimal(18, 3),
        unitCost,
      )
      .input("effectiveDate", sql.Date, effectiveDate)
      .query(`
        UPDATE dbo.ProductCurrentCosts
        SET
          RecipeId = @recipeId,
          TotalCost = @totalCost,
          OutputQuantity = @outputQuantity,
          UnitCost = @unitCost,
          ProfitMargin = 0,
          SellingPrice = @unitCost,
          EffectiveDate = @effectiveDate,
          UpdatedAt = SYSDATETIME()
        WHERE Id = @id;
      `);
  } else {
    await getRequest(transaction)
      .input("productId", sql.BigInt, productId)
      .input("recipeId", sql.BigInt, recipeId)
      .input(
        "totalCost",
        sql.Decimal(18, 3),
        totalCost,
      )
      .input(
        "outputQuantity",
        sql.Decimal(18, 3),
        outputQuantity,
      )
      .input(
        "unitCost",
        sql.Decimal(18, 3),
        unitCost,
      )
      .input("effectiveDate", sql.Date, effectiveDate)
      .query(`
        INSERT INTO dbo.ProductCurrentCosts (
          ProductId,
          RecipeId,
          TotalCost,
          OutputQuantity,
          UnitCost,
          ProfitMargin,
          SellingPrice,
          EffectiveDate
        )
        VALUES (
          @productId,
          @recipeId,
          @totalCost,
          @outputQuantity,
          @unitCost,
          0,
          @unitCost,
          @effectiveDate
        );
      `);
  }
}
