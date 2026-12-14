import { retailPoolPromise, sql } from "../config/db.js";

/* -------------------------------------------------------------------------- */
/* Helpers                                                                    */
/* -------------------------------------------------------------------------- */

const toNumber = (value, fallback = 0) => {
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
};

const toText = (value) => String(value ?? "").trim();

const toNullableNumber = (value) => {
  if (value === null || value === undefined || value === "") return null;

  const number = Number(value);
  return Number.isFinite(number) ? number : null;
};

const getUserId = (req) => {
  const id = req.user?.id ?? req.user?.userId ?? req.user?.user_id;
  const number = Number(id);

  return Number.isInteger(number) && number > 0 ? number : null;
};

const getManagementPool = async () => retailPoolPromise;
const getRetailPool = async () => retailPoolPromise;

const formatDate = (value) => {
  if (!value) return "";

  if (typeof value === "string") {
    return value.slice(0, 10);
  }

  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    return [
      value.getFullYear(),
      String(value.getMonth() + 1).padStart(2, "0"),
      String(value.getDate()).padStart(2, "0"),
    ].join("-");
  }

  const date = new Date(value);

  return Number.isNaN(date.getTime()) ? "" : date.toISOString().slice(0, 10);
};

const sendError = (res, error, message) => {
  console.error(message, error);

  return res.status(500).json({
    success: false,
    message,
    ...(process.env.NODE_ENV !== "production" ? { error: error.message } : {}),
  });
};

const normalizeIngredient = (item = {}) => {
  const toNullableText = (value, maxLength = null) => {
    if (value === null || value === undefined || String(value).trim() === "") {
      return null;
    }

    const text = toText(value);
    return maxLength ? text.slice(0, maxLength) : text;
  };

  const toNullableDecimal = (value) => {
    if (value === null || value === undefined || value === "") {
      return null;
    }

    const number = Number(value);
    return Number.isFinite(number) ? number : null;
  };

  const toNullableBoolean = (value) => {
    if (value === null || value === undefined || value === "") {
      return null;
    }

    if (typeof value === "boolean") return value;
    if (value === 1 || value === "1" || value === "true") return true;
    if (value === 0 || value === "0" || value === "false") return false;

    return null;
  };

  return {
    // بيانات المكون الأساسية
    componentProductId: toNumber(
      item.costProductId ?? item.componentProductId ?? item.productId,
    ),

    name: toText(item.name ?? item.productName),
    barcode: toText(item.barcode),
    itemean: toText(item.itemean),
    productCode: toText(item.productCode),

    category: toText(
      item.category ??
        item.productCategory ??
        (item.isPoultry ? "POULTRY" : "RAW_MATERIAL"),
    ).toUpperCase(),

    exchangeType: toText(item.exchangeType ?? item.poultryType).toUpperCase(),

    supplierId: toNullableNumber(item.supplierId),

    // نوع السعر الخاص بكل خامة: sale أو cost فقط.
    // لا نفترض نوعًا بديلًا إذا كانت القيمة غير محددة.
    priceType: ["sale", "cost"].includes(toText(item.priceType).toLowerCase())
      ? toText(item.priceType).toLowerCase()
      : null,

    // بيانات الكمية والتكلفة
    quantity: toNumber(item.quantity),
    unit: toText(item.unit || "KG").slice(0, 20),

    unitPrice: toNumber(item.unitPrice ?? item.componentUnitCost),
    totalCost: toNumber(item.totalCost ?? item.totalComponentCost),

    // بيانات طريقة الحساب والعبوة
    calculationType: toNullableText(item.calculationType, 20),

    packageSize: toNullableDecimal(item.packageSize),
    packageUnit: toNullableText(item.packageUnit, 20),

    pieceMode: toNullableText(item.pieceMode, 20),
    packagePieces: toNullableDecimal(item.packagePieces),

    pieceWeight: toNullableDecimal(item.pieceWeight),
    pieceWeightUnit: toNullableText(item.pieceWeightUnit, 20),

    quantityKg: toNullableDecimal(item.quantityKg),

    // مصدر السعر وتاريخ التكلفة
    priceSource: toNullableText(item.priceSource, 100),
    costDate: toNullableText(item.costDate, 10),

    // هل المكون من الدواجن؟
    isPoultry: toNullableBoolean(item.isPoultry),

    notes: toText(item.notes),
  };
};

const getCategory = (value) => {
  const category = toText(value).toUpperCase();

  const aliases = {
    MATERIAL: "RAW_MATERIAL",
    RAW_MATERIAL: "RAW_MATERIAL",
    PACKED: "PACKED",
    MANUFACTURED: "MANUFACTURED",
    POULTRY: "POULTRY",
  };

  return aliases[category] || null;
};

/**
 * إنشاء IN parameters بشكل آمن.
 * لا يتم إدخال قيم المستخدم مباشرة داخل SQL.
 */
const addInParameters = (request, values, prefix, type = sql.VarChar(100)) => {
  const uniqueValues = [
    ...new Set(values.map((value) => toText(value)).filter(Boolean)),
  ];

  const parameters = uniqueValues.map((value, index) => {
    const parameterName = `${prefix}${index}`;

    request.input(parameterName, type, value);

    return `@${parameterName}`;
  });

  return {
    values: uniqueValues,
    clause: parameters.length ? parameters.join(", ") : "NULL",
  };
};

const getSupplierNames = async (retailPool, supplierIds = []) => {
  const ids = [
    ...new Set(
      supplierIds.map(Number).filter((id) => Number.isInteger(id) && id > 0),
    ),
  ];

  if (!ids.length) return new Map();

  const request = retailPool.request();

  const parameters = ids.map((id, index) => {
    request.input(`supplier${index}`, sql.Int, id);
    return `@supplier${index}`;
  });

  const result = await request.query(`
    SELECT
      supplierno AS id,
      a_name AS name
    FROM dbo.sys_supplier
    WHERE supplierno IN (${parameters.join(", ")})
  `);

  return new Map(
    result.recordset.map((row) => [Number(row.id), toText(row.name)]),
  );
};

const getSupplierName = (supplierNames, supplierId) =>
  supplierNames.get(Number(supplierId)) || "";

/* -------------------------------------------------------------------------- */
/* Resolve Manufactured Product From Retail                                  */
/* -------------------------------------------------------------------------- */

const resolveManufacturedRetailProduct = async (
  retailPool,
  scaleCode,
  identifiers = {},
) => {
  const code = toText(scaleCode);
  const itemean = toText(identifiers.itemean);
  const barcode = toText(identifiers.barcode);

  if (!code && !itemean && !barcode) {
    throw new Error("من فضلك أدخل كود الميزان الخاص بالمنتج المصنع");
  }

  const result = await retailPool
    .request()
    .input("scaleCode", sql.VarChar(100), code || null)
    .input("itemean", sql.VarChar(100), itemean || null)
    .input("barcode", sql.VarChar(100), barcode || null).query(`
      SELECT TOP (1)
        i.itemean,

        COALESCE(
          NULLIF(LTRIM(RTRIM(p.a_name)), ''),
          i.a_name
        ) AS name,

        sc.scale_id AS scaleId,

        COALESCE(
          NULLIF(LTRIM(RTRIM(sc.barcode)), ''),
          NULLIF(LTRIM(RTRIM(p.barcode)), ''),
          (
            SELECT TOP (1)
              NULLIF(LTRIM(RTRIM(iu.barcode)), '')
            FROM dbo.sys_item_units iu
            WHERE iu.itemean = i.itemean
              AND (
                sc.unit IS NULL
                OR iu.unit = sc.unit
              )
              AND NULLIF(LTRIM(RTRIM(iu.barcode)), '') IS NOT NULL
            ORDER BY iu.unit
          ),
          (
            SELECT TOP (1)
              NULLIF(LTRIM(RTRIM(iu.barcode)), '')
            FROM dbo.sys_item_units iu
            WHERE iu.itemean = i.itemean
              AND NULLIF(LTRIM(RTRIM(iu.barcode)), '') IS NOT NULL
            ORDER BY iu.unit
          )
        ) AS barcode

      FROM dbo.sys_item i

      OUTER APPLY (
        SELECT TOP (1)
          s.scale_id,
          s.barcode,
          s.unit
        FROM dbo.sys_item_scales s
        WHERE s.itemean = i.itemean
          AND @scaleCode IS NOT NULL
          AND LTRIM(RTRIM(CONVERT(VARCHAR(100), s.scale_id))) =
              LTRIM(RTRIM(@scaleCode))
        ORDER BY s.scale_id
      ) sc

      OUTER APPLY (
        SELECT TOP (1)
          pi.barcode,
          pi.a_name
        FROM dbo.pos_items pi
        WHERE
          (
            NULLIF(LTRIM(RTRIM(sc.barcode)), '') IS NOT NULL
            AND LTRIM(RTRIM(pi.barcode)) =
                LTRIM(RTRIM(sc.barcode))
          )
          OR
          (
            @barcode IS NOT NULL
            AND LTRIM(RTRIM(pi.barcode)) =
                LTRIM(RTRIM(@barcode))
          )
        ORDER BY
          CASE
            WHEN LTRIM(RTRIM(pi.barcode)) =
                 LTRIM(RTRIM(sc.barcode))
            THEN 1
            ELSE 2
          END
      ) p

      WHERE
        (
          @scaleCode IS NOT NULL
          AND sc.scale_id IS NOT NULL
        )

        OR

        (
          @itemean IS NOT NULL
          AND LTRIM(RTRIM(CONVERT(VARCHAR(100), i.itemean))) =
              LTRIM(RTRIM(@itemean))
        )

        OR

        (
          @barcode IS NOT NULL
          AND EXISTS (
            SELECT 1
            FROM dbo.sys_item_units iu
            WHERE iu.itemean = i.itemean
              AND LTRIM(RTRIM(CONVERT(VARCHAR(100), iu.barcode))) =
                  LTRIM(RTRIM(@barcode))
          )
        )

        OR

        (
          @barcode IS NOT NULL
          AND EXISTS (
            SELECT 1
            FROM dbo.sys_item_scales s
            WHERE s.itemean = i.itemean
              AND LTRIM(RTRIM(CONVERT(VARCHAR(100), s.barcode))) =
                  LTRIM(RTRIM(@barcode))
          )
        )

      ORDER BY
        CASE
          WHEN sc.scale_id IS NOT NULL THEN 1

          WHEN @barcode IS NOT NULL
            AND p.barcode IS NOT NULL THEN 2

          WHEN @itemean IS NOT NULL
            AND LTRIM(RTRIM(CONVERT(VARCHAR(100), i.itemean))) =
                LTRIM(RTRIM(@itemean))
          THEN 3

          ELSE 4
        END
    `);

  const product = result.recordset?.[0];

  if (!product) {
    throw new Error(
      code
        ? `لم يتم العثور على منتج مرتبط بكود الميزان: ${code}`
        : "لم يتم العثور على المنتج في قاعدة بيانات Retail باستخدام Itemean أو Barcode",
    );
  }

  return {
    productCode: toText(product.scaleId) || code,
    itemean: toText(product.itemean),
    barcode: toText(product.barcode),
    name: toText(product.name),
  };
};

/* -------------------------------------------------------------------------- */
/* Resolve Base Product From Retail                                           */
/* -------------------------------------------------------------------------- */

const resolveBaseProduct = async (retailPool, baseProductId) => {
  const id = toText(baseProductId);

  if (!id) {
    return {
      baseProductItemean: null,
      baseProductBarcode: null,
      baseProductName: "",
    };
  }

  const result = await retailPool
    .request()
    .input("baseProductId", sql.VarChar(100), id).query(`
      SELECT TOP (1)
        i.itemean,
        i.a_name AS name,

        COALESCE(
          (
            SELECT TOP (1)
              NULLIF(LTRIM(RTRIM(iu.barcode)), '')
            FROM dbo.sys_item_units iu
            WHERE iu.itemean = i.itemean
              AND NULLIF(LTRIM(RTRIM(iu.barcode)), '') IS NOT NULL
            ORDER BY iu.unit
          ),

          (
            SELECT TOP (1)
              NULLIF(LTRIM(RTRIM(sc.barcode)), '')
            FROM dbo.sys_item_scales sc
            WHERE sc.itemean = i.itemean
              AND NULLIF(LTRIM(RTRIM(sc.barcode)), '') IS NOT NULL
            ORDER BY sc.scale_id
          )
        ) AS barcode

      FROM dbo.sys_item i

      WHERE
        LTRIM(RTRIM(CONVERT(VARCHAR(100), i.itemean))) =
          LTRIM(RTRIM(@baseProductId))

        OR EXISTS (
          SELECT 1
          FROM dbo.sys_item_units iu
          WHERE iu.itemean = i.itemean
            AND LTRIM(RTRIM(CONVERT(VARCHAR(100), iu.barcode))) =
                LTRIM(RTRIM(@baseProductId))
        )

        OR EXISTS (
          SELECT 1
          FROM dbo.sys_item_scales sc
          WHERE sc.itemean = i.itemean
            AND LTRIM(RTRIM(CONVERT(VARCHAR(100), sc.barcode))) =
                LTRIM(RTRIM(@baseProductId))
        )

        OR EXISTS (
          SELECT 1
          FROM dbo.sys_item_scales sc
          WHERE sc.itemean = i.itemean
            AND LTRIM(RTRIM(CONVERT(VARCHAR(100), sc.scale_id))) =
                LTRIM(RTRIM(@baseProductId))
        )

      ORDER BY
        CASE
          WHEN LTRIM(RTRIM(CONVERT(VARCHAR(100), i.itemean))) =
               LTRIM(RTRIM(@baseProductId))
          THEN 1
          ELSE 2
        END
    `);

  const row = result.recordset?.[0];

  if (!row) {
    throw new Error(
      `لم يتم العثور على المنتج الأساسي باستخدام Itemean أو Barcode أو كود الميزان: ${id}`,
    );
  }

  return {
    baseProductItemean: toText(row.itemean) || null,
    baseProductBarcode: toText(row.barcode) || null,
    baseProductName: toText(row.name),
  };
};

/* -------------------------------------------------------------------------- */
/* Recipe Details                                                             */
/* -------------------------------------------------------------------------- */

const getRecipeIngredients = async (managementPool, retailPool, recipeId) => {
  const [ingredientsResult, snapshotsResult] = await Promise.all([
    managementPool.request().input("recipeId", sql.BigInt, recipeId).query(`
        SELECT
          ri.Id AS id,
          ri.RecipeId AS recipeId,
          ri.ComponentProductId AS costProductId,
          ri.Quantity AS quantity,
          ri.Unit AS unit,
          ri.SupplierId AS supplierId,
          ri.SortOrder AS sortOrder,
          ri.Notes AS notes,

          -- بيانات العبوة وطريقة الحساب
          ri.CalculationType AS calculationType,
          ri.PackageSize AS packageSize,
          ri.PackageUnit AS packageUnit,
          ri.UnitPrice AS unitPrice,
          ri.PriceType AS priceType,
          ri.PieceMode AS pieceMode,
          ri.PackagePieces AS packagePieces,
          ri.PieceWeight AS pieceWeight,
          ri.PieceWeightUnit AS pieceWeightUnit,
          ri.QuantityKg AS quantityKg,
          ri.TotalCost AS totalCost,
          ri.PriceSource AS priceSource,
          ri.CostDate AS ingredientCostDate,
          ri.IsPoultry AS isPoultry,

          cp.ProductName AS name,
          cp.ProductCode AS productCode,
          cp.Itemean AS itemean,
          cp.Barcode AS barcode,
          cp.ProductCategory AS productCategory,
          cp.ExchangeType AS exchangeType,
          cp.BaseUnit AS baseUnit

        FROM dbo.ProductRecipeItems ri

        INNER JOIN dbo.CostProducts cp
          ON cp.Id = ri.ComponentProductId

        WHERE ri.RecipeId = @recipeId

        ORDER BY ri.SortOrder, ri.Id;
      `),

    managementPool.request().input("recipeId", sql.BigInt, recipeId).query(`
        SELECT
          ci.ComponentProductId AS costProductId,
          ci.SupplierId AS supplierId,
          ci.Quantity AS quantity,
          ci.Unit AS unit,
          ci.ComponentUnitCost AS unitPrice,
          ci.TotalComponentCost AS totalCost

        FROM dbo.ProductCostCalculationItems ci

        INNER JOIN dbo.ProductCostHistory h
          ON h.Id = ci.ProductCostHistoryId

        WHERE h.RecipeId = @recipeId
          AND h.Id = (
            SELECT TOP (1) h2.Id
            FROM dbo.ProductCostHistory h2
            WHERE h2.RecipeId = @recipeId
            ORDER BY h2.EffectiveDate DESC, h2.Id DESC
          );
      `),
  ]);

  const snapshots = new Map();

  for (const row of snapshotsResult.recordset) {
    const key = `${row.costProductId}:${row.supplierId ?? ""}`;
    snapshots.set(key, row);
  }

  const supplierIds = [
    ...new Set(
      ingredientsResult.recordset
        .map((item) => item.supplierId)
        .filter((id) => id !== null && id !== undefined)
        .map(Number),
    ),
  ];

  const supplierNames = supplierIds.length
    ? await getSupplierNames(retailPool, supplierIds)
    : new Map();

  return ingredientsResult.recordset.map((item) => {
    const key = `${item.costProductId}:${item.supplierId ?? ""}`;
    const snapshot = snapshots.get(key) || {};

    const exchangeType = toText(item.exchangeType).toUpperCase();
    const category = toText(item.productCategory).toUpperCase();

    const isPoultry =
      item.isPoultry !== null && item.isPoultry !== undefined
        ? Boolean(item.isPoultry)
        : category === "POULTRY";

    return {
      ...item,

      id: Number(item.id),
      recipeId: Number(item.recipeId),
      costProductId: Number(item.costProductId),

      quantity: toNumber(item.quantity),
      unit: item.unit || "KG",

      supplierId: toNullableNumber(item.supplierId),
      supplierName: getSupplierName(supplierNames, item.supplierId),

      priceType: ["sale", "cost"].includes(toText(item.priceType).toLowerCase())
        ? toText(item.priceType).toLowerCase()
        : null,

      // نقرأ التكلفة المحفوظة في الوصفة أولًا،
      // ونستخدم آخر Snapshot كقيمة احتياطية.
      unitPrice: toNumber(item.unitPrice ?? snapshot.unitPrice),

      totalCost: toNumber(item.totalCost ?? snapshot.totalCost),

      priceUnit: snapshot.unit || item.unit,

      // بيانات العبوة
      calculationType: item.calculationType ?? null,
      packageSize: toNullableNumber(item.packageSize),
      packageUnit: item.packageUnit ?? null,

      pieceMode: item.pieceMode ?? null,
      packagePieces: toNullableNumber(item.packagePieces),

      pieceWeight: toNullableNumber(item.pieceWeight),
      pieceWeightUnit: item.pieceWeightUnit ?? null,

      quantityKg: toNullableNumber(item.quantityKg),

      priceSource:
        item.priceSource || (item.supplierId ? "SUPPLIER" : "CATALOG"),

      costDate: item.ingredientCostDate
        ? formatDate(item.ingredientCostDate)
        : null,

      isPoultry,

      exchangeType,

      poultryTypeLabel:
        exchangeType === "BALADI"
          ? "بلدي"
          : exchangeType === "WHITE"
            ? "أبيض"
            : "",
    };
  });
};

/* -------------------------------------------------------------------------- */
/* Batch Recipe Details For Products List                                     */
/* -------------------------------------------------------------------------- */

const getRecipeIngredientsBatch = async (
  managementPool,
  retailPool,
  recipeIds = [],
) => {
  const ids = [
    ...new Set(
      recipeIds.map(Number).filter((id) => Number.isInteger(id) && id > 0),
    ),
  ];

  const output = new Map(ids.map((id) => [id, []]));

  if (!ids.length) return output;

  const request = managementPool.request();

  const inClause = ids.map((id, index) => {
    request.input(`recipe${index}`, sql.BigInt, id);
    return `@recipe${index}`;
  });

  const snapshotRequest = managementPool.request();

  const snapshotInClause = ids.map((id, index) => {
    snapshotRequest.input(`snapshotRecipe${index}`, sql.BigInt, id);

    return `@snapshotRecipe${index}`;
  });

  const [ingredientsResult, snapshotsResult] = await Promise.all([
    request.query(`
      SELECT
        ri.RecipeId AS recipeId,
        ri.Id AS id,
        ri.ComponentProductId AS costProductId,
        ri.Quantity AS quantity,
        ri.Unit AS unit,
        ri.SupplierId AS supplierId,
        ri.SortOrder AS sortOrder,
        ri.Notes AS notes,

        -- بيانات العبوة وطريقة الحساب
        ri.CalculationType AS calculationType,
        ri.PackageSize AS packageSize,
        ri.PackageUnit AS packageUnit,
        ri.UnitPrice AS unitPrice,
        ri.PriceType AS priceType,
        ri.PieceMode AS pieceMode,
        ri.PackagePieces AS packagePieces,
        ri.PieceWeight AS pieceWeight,
        ri.PieceWeightUnit AS pieceWeightUnit,
        ri.QuantityKg AS quantityKg,
        ri.TotalCost AS totalCost,
        ri.PriceSource AS priceSource,
        ri.CostDate AS ingredientCostDate,
        ri.IsPoultry AS isPoultry,

        cp.ProductName AS name,
        cp.ProductCode AS productCode,
        cp.Itemean AS itemean,
        cp.Barcode AS barcode,
        cp.ProductCategory AS productCategory,
        cp.ExchangeType AS exchangeType,
        cp.BaseUnit AS baseUnit

      FROM dbo.ProductRecipeItems ri

      INNER JOIN dbo.CostProducts cp
        ON cp.Id = ri.ComponentProductId

      WHERE ri.RecipeId IN (${inClause.join(", ")})

      ORDER BY ri.RecipeId, ri.SortOrder, ri.Id;
    `),

    snapshotRequest.query(`
      ;WITH LatestHistory AS (
        SELECT
          h.Id,
          h.RecipeId,

          ROW_NUMBER() OVER (
            PARTITION BY h.RecipeId
            ORDER BY h.EffectiveDate DESC, h.Id DESC
          ) AS rowNumber

        FROM dbo.ProductCostHistory h

        WHERE h.RecipeId IN (${snapshotInClause.join(", ")})
      )

      SELECT
        h.RecipeId AS recipeId,
        ci.ComponentProductId AS costProductId,
        ci.SupplierId AS supplierId,
        ci.Quantity AS quantity,
        ci.Unit AS unit,
        ci.ComponentUnitCost AS unitPrice,
        ci.TotalComponentCost AS totalCost

      FROM LatestHistory h

      INNER JOIN dbo.ProductCostCalculationItems ci
        ON ci.ProductCostHistoryId = h.Id

      WHERE h.rowNumber = 1;
    `),
  ]);

  const snapshotsByRecipe = new Map();

  for (const row of snapshotsResult.recordset) {
    const recipeId = Number(row.recipeId);

    if (!snapshotsByRecipe.has(recipeId)) {
      snapshotsByRecipe.set(recipeId, new Map());
    }

    const key = `${row.costProductId}:${row.supplierId ?? ""}`;

    snapshotsByRecipe.get(recipeId).set(key, row);
  }

  const supplierIds = [
    ...new Set(
      ingredientsResult.recordset
        .map((row) => Number(row.supplierId))
        .filter((id) => Number.isInteger(id) && id > 0),
    ),
  ];

  const supplierNames = await getSupplierNames(retailPool, supplierIds);

  for (const item of ingredientsResult.recordset) {
    const recipeId = Number(item.recipeId);

    const snapshotKey = `${item.costProductId}:${item.supplierId ?? ""}`;

    const snapshot = snapshotsByRecipe.get(recipeId)?.get(snapshotKey) || {};

    const exchangeType = toText(item.exchangeType).toUpperCase();

    const category = toText(item.productCategory).toUpperCase();

    const isPoultry =
      item.isPoultry !== null && item.isPoultry !== undefined
        ? Boolean(item.isPoultry)
        : category === "POULTRY";

    output.get(recipeId).push({
      ...item,

      id: Number(item.id),
      recipeId,

      costProductId: Number(item.costProductId),

      quantity: toNumber(item.quantity),
      unit: item.unit || "KG",

      supplierId: toNullableNumber(item.supplierId),
      supplierName: getSupplierName(supplierNames, item.supplierId),

      priceType: ["sale", "cost"].includes(toText(item.priceType).toLowerCase())
        ? toText(item.priceType).toLowerCase()
        : null,

      unitPrice: toNumber(item.unitPrice ?? snapshot.unitPrice),

      totalCost: toNumber(item.totalCost ?? snapshot.totalCost),

      priceUnit: snapshot.unit || item.unit,

      // بيانات العبوة
      calculationType: item.calculationType ?? null,
      packageSize: toNullableNumber(item.packageSize),
      packageUnit: item.packageUnit ?? null,

      pieceMode: item.pieceMode ?? null,
      packagePieces: toNullableNumber(item.packagePieces),

      pieceWeight: toNullableNumber(item.pieceWeight),
      pieceWeightUnit: item.pieceWeightUnit ?? null,

      quantityKg: toNullableNumber(item.quantityKg),

      priceSource:
        item.priceSource || (item.supplierId ? "SUPPLIER" : "CATALOG"),

      costDate: item.ingredientCostDate
        ? formatDate(item.ingredientCostDate)
        : null,

      isPoultry,

      exchangeType,

      poultryTypeLabel:
        exchangeType === "BALADI"
          ? "بلدي"
          : exchangeType === "WHITE"
            ? "أبيض"
            : "",
    });
  }

  return output;
};

/* -------------------------------------------------------------------------- */
/* Batch Recipe Details For Manufacturing Cost Report                        */
/* -------------------------------------------------------------------------- */

const getRecipeIngredientsBatchForReport = async (
  managementPool,
  retailPool,
  recipeIds = [],
) => {
  const ids = [
    ...new Set(
      recipeIds.map(Number).filter((id) => Number.isInteger(id) && id > 0),
    ),
  ];

  const output = new Map(ids.map((id) => [id, []]));
  if (!ids.length) return output;

  const request = managementPool.request();
  const recipeParams = ids.map((id, index) => {
    request.input(`reportRecipe${index}`, sql.BigInt, id);
    return `@reportRecipe${index}`;
  });

  const snapshotRequest = managementPool.request();
  const snapshotParams = ids.map((id, index) => {
    snapshotRequest.input(`reportSnapshotRecipe${index}`, sql.BigInt, id);
    return `@reportSnapshotRecipe${index}`;
  });

  const [ingredientsResult, snapshotsResult] = await Promise.all([
    request.query(`
      SELECT
        ri.RecipeId AS recipeId,
        ri.Id AS id,
        ri.ComponentProductId AS costProductId,
        ri.Quantity AS quantity,
        ri.Unit AS unit,
        ri.SupplierId AS supplierId,
        ri.SortOrder AS sortOrder,
        ri.Notes AS notes,
        ri.CalculationType AS calculationType,
        ri.PackageSize AS packageSize,
        ri.PackageUnit AS packageUnit,
        ri.UnitPrice AS unitPrice,
        ri.PriceType AS priceType,
        ri.PieceMode AS pieceMode,
        ri.PackagePieces AS packagePieces,
        ri.PieceWeight AS pieceWeight,
        ri.PieceWeightUnit AS pieceWeightUnit,
        ri.QuantityKg AS quantityKg,
        ri.TotalCost AS totalCost,
        ri.PriceSource AS priceSource,
        ri.CostDate AS ingredientCostDate,
        iu.itemean AS itemean,
        iu.barcode AS barcode,
        i.a_name AS name,
        iu.unit AS baseUnit
      FROM dbo.ProductRecipeItems ri
      INNER JOIN dbo.CostProducts cp
        ON cp.Id = ri.ComponentProductId
      OUTER APPLY (
        SELECT TOP (1)
          itemUnit.itemean,
          itemUnit.barcode,
          itemUnit.unit
        FROM dbo.sys_item_units itemUnit
        WHERE NULLIF(LTRIM(RTRIM(CONVERT(VARCHAR(100), cp.Barcode))), '') IS NOT NULL
          AND LTRIM(RTRIM(CONVERT(VARCHAR(100), itemUnit.barcode))) =
              LTRIM(RTRIM(CONVERT(VARCHAR(100), cp.Barcode)))
        ORDER BY itemUnit.unit
      ) iu
      LEFT JOIN dbo.sys_item i
        ON i.itemean = iu.itemean
      WHERE ri.RecipeId IN (${recipeParams.join(', ')})
      ORDER BY ri.RecipeId, ri.SortOrder, ri.Id;
    `),
    snapshotRequest.query(`
      ;WITH LatestHistory AS (
        SELECT
          h.Id,
          h.RecipeId,
          ROW_NUMBER() OVER (
            PARTITION BY h.RecipeId
            ORDER BY h.EffectiveDate DESC, h.Id DESC
          ) AS rowNumber
        FROM dbo.ProductCostHistory h
        WHERE h.RecipeId IN (${snapshotParams.join(', ')})
      )
      SELECT
        h.RecipeId AS recipeId,
        ci.ComponentProductId AS costProductId,
        ci.SupplierId AS supplierId,
        ci.Unit AS unit,
        ci.ComponentUnitCost AS unitPrice,
        ci.TotalComponentCost AS totalCost
      FROM LatestHistory h
      INNER JOIN dbo.ProductCostCalculationItems ci
        ON ci.ProductCostHistoryId = h.Id
      WHERE h.rowNumber = 1;
    `),
  ]);

  const snapshotsByRecipe = new Map();
  for (const row of snapshotsResult.recordset || []) {
    const recipeId = Number(row.recipeId);
    if (!snapshotsByRecipe.has(recipeId)) snapshotsByRecipe.set(recipeId, new Map());
    snapshotsByRecipe.get(recipeId).set(
      `${row.costProductId}:${row.supplierId ?? ''}`,
      row,
    );
  }

  const supplierIds = [
    ...new Set(
      (ingredientsResult.recordset || [])
        .map((row) => Number(row.supplierId))
        .filter((id) => Number.isInteger(id) && id > 0),
    ),
  ];
  const supplierNames = await getSupplierNames(retailPool, supplierIds);

  for (const item of ingredientsResult.recordset || []) {
    const recipeId = Number(item.recipeId);
    const snapshot =
      snapshotsByRecipe.get(recipeId)?.get(
        `${item.costProductId}:${item.supplierId ?? ''}`,
      ) || {};

    output.get(recipeId).push({
      ...item,
      id: Number(item.id),
      recipeId,
      costProductId: Number(item.costProductId),
      quantity: toNumber(item.quantity),
      unit: item.unit || 'KG',
      supplierId: toNullableNumber(item.supplierId),
      supplierName: getSupplierName(supplierNames, item.supplierId),
      priceType: ['sale', 'cost'].includes(toText(item.priceType).toLowerCase())
        ? toText(item.priceType).toLowerCase()
        : null,
      unitPrice: toNumber(item.unitPrice ?? snapshot.unitPrice),
      totalCost: toNumber(item.totalCost ?? snapshot.totalCost),
      priceUnit: snapshot.unit || item.unit,
      calculationType: item.calculationType ?? null,
      packageSize: toNullableNumber(item.packageSize),
      packageUnit: item.packageUnit ?? null,
      pieceMode: item.pieceMode ?? null,
      packagePieces: toNullableNumber(item.packagePieces),
      pieceWeight: toNullableNumber(item.pieceWeight),
      pieceWeightUnit: item.pieceWeightUnit ?? null,
      quantityKg: toNullableNumber(item.quantityKg),
      priceSource: item.priceSource || (item.supplierId ? 'SUPPLIER' : 'CATALOG'),
      costDate: item.ingredientCostDate ? formatDate(item.ingredientCostDate) : null,
      // هذا المسار خاص بالخامات العادية ولا يقرأ تصنيف الدواجن.
      isPoultry: false,
    });
  }

  return output;
};

/* -------------------------------------------------------------------------- */
/* Batch Base Products Lookup                                                 */
/* -------------------------------------------------------------------------- */

const getBaseProductsBatch = async (retailPool, products = []) => {
  const itemeans = [
    ...new Set(
      products.map((item) => toText(item.baseProductItemean)).filter(Boolean),
    ),
  ];

  const barcodes = [
    ...new Set(
      products.map((item) => toText(item.baseProductBarcode)).filter(Boolean),
    ),
  ];

  const output = new Map();

  if (!itemeans.length && !barcodes.length) return output;

  const request = retailPool.request();

  const itemeanIn = addInParameters(
    request,
    itemeans,
    "baseItemean",
    sql.VarChar(100),
  );

  const barcodeIn = addInParameters(
    request,
    barcodes,
    "baseBarcode",
    sql.VarChar(100),
  );

  const result = await request.query(`
    SELECT
      i.itemean,
      i.a_name AS name,

      COALESCE(
        (
          SELECT TOP (1)
            NULLIF(LTRIM(RTRIM(iu.barcode)), '')
          FROM dbo.sys_item_units iu
          WHERE iu.itemean = i.itemean
            AND NULLIF(LTRIM(RTRIM(iu.barcode)), '') IS NOT NULL
          ORDER BY iu.unit
        ),

        (
          SELECT TOP (1)
            NULLIF(LTRIM(RTRIM(sc.barcode)), '')
          FROM dbo.sys_item_scales sc
          WHERE sc.itemean = i.itemean
            AND NULLIF(LTRIM(RTRIM(sc.barcode)), '') IS NOT NULL
          ORDER BY sc.scale_id
        )
      ) AS barcode

    FROM dbo.sys_item i

    WHERE
      ${
        itemeanIn.values.length
          ? `LTRIM(RTRIM(CONVERT(VARCHAR(100), i.itemean))) IN (${itemeanIn.clause})`
          : "1 = 0"
      }

      OR

      ${
        barcodeIn.values.length
          ? `EXISTS (
              SELECT 1
              FROM dbo.sys_item_units iu
              WHERE iu.itemean = i.itemean
                AND LTRIM(RTRIM(CONVERT(VARCHAR(100), iu.barcode))) IN (${barcodeIn.clause})
            )`
          : "1 = 0"
      }

      OR

      ${
        barcodeIn.values.length
          ? `EXISTS (
              SELECT 1
              FROM dbo.sys_item_scales sc
              WHERE sc.itemean = i.itemean
                AND LTRIM(RTRIM(CONVERT(VARCHAR(100), sc.barcode))) IN (${barcodeIn.clause})
            )`
          : "1 = 0"
      }
  `);

  for (const row of result.recordset) {
    const itemean = toText(row.itemean);
    const barcode = toText(row.barcode);

    const value = {
      itemean,
      barcode,
      name: toText(row.name),
    };

    if (itemean) output.set(`itemean:${itemean}`, value);
    if (barcode) output.set(`barcode:${barcode}`, value);
  }

  return output;
};

/* -------------------------------------------------------------------------- */
/* Resolve Existing Component By Identifiers                                  */
/* -------------------------------------------------------------------------- */

const findExistingComponent = async (transaction, item) => {
  const itemean = toText(item.itemean);
  const barcode = toText(item.barcode);
  const productCode = toText(item.productCode);

  const result = await transaction
    .request()
    .input("itemean", sql.VarChar(100), itemean || null)
    .input("barcode", sql.VarChar(100), barcode || null)
    .input("productCode", sql.NVarChar(100), productCode || null).query(`
      SELECT TOP (1)
        Id,
        IsActive,
        ProductName,
        Itemean,
        Barcode,
        ProductCode

      FROM dbo.CostProducts WITH (UPDLOCK, HOLDLOCK)

      WHERE
        (
          @itemean IS NOT NULL
          AND NULLIF(LTRIM(RTRIM(Itemean)), '') IS NOT NULL
          AND LTRIM(RTRIM(Itemean)) = LTRIM(RTRIM(@itemean))
        )

        OR

        (
          @barcode IS NOT NULL
          AND NULLIF(LTRIM(RTRIM(Barcode)), '') IS NOT NULL
          AND LTRIM(RTRIM(Barcode)) = LTRIM(RTRIM(@barcode))
        )

        OR

        (
          @productCode IS NOT NULL
          AND NULLIF(LTRIM(RTRIM(ProductCode)), '') IS NOT NULL
          AND LTRIM(RTRIM(ProductCode)) = LTRIM(RTRIM(@productCode))
        )

      ORDER BY
        CASE
          WHEN @itemean IS NOT NULL
            AND LTRIM(RTRIM(Itemean)) = LTRIM(RTRIM(@itemean))
            THEN 1

          WHEN @barcode IS NOT NULL
            AND LTRIM(RTRIM(Barcode)) = LTRIM(RTRIM(@barcode))
            THEN 2

          WHEN @productCode IS NOT NULL
            AND LTRIM(RTRIM(ProductCode)) = LTRIM(RTRIM(@productCode))
            THEN 3

          ELSE 4
        END,

        Id
    `);

  return result.recordset[0] || null;
};

/* -------------------------------------------------------------------------- */
/* Controller                                                                 */
/* -------------------------------------------------------------------------- */

class processedMealsManufacturingCostController {
  /* ------------------------------------------------------------------------ */
  /* Retail Product Lookup                                                    */
  /* ------------------------------------------------------------------------ */

  static async getProductByBarcode(req, res) {
    try {
      const pool = await getRetailPool();

      // =========================================================
      // 0. تجهيز قيمة البحث
      // =========================================================

      const search = toText(req.params.barcode);

      const isScaleCode = /^\d{1,5}$/.test(search);

      // مثال:
      // 10320 => 23103200000
      // 12345 => 23123450000
      const normalizedSearch = isScaleCode
        ? `23${search.padStart(5, "0")}00000`
        : search;

      if (!search) {
        return res.status(400).json({
          success: false,
          message: "من فضلك أدخل الباركود أو رقم الميزان أو اسم المنتج",
        });
      }

      // =========================================================
      // 1. البحث عن المنتج حسب الأولوية
      // =========================================================

      const result = await pool
        .request()
        .input("search", sql.NVarChar(250), search)
        .input("normalizedSearch", sql.NVarChar(250), normalizedSearch)
        .input("prefix", sql.NVarChar(251), `${normalizedSearch}%`).query(`
        ;WITH SearchResults AS (

          -- Itemean مباشر
          SELECT
            i.itemean,
            0 AS Priority
          FROM dbo.sys_item i
          WHERE i.itemean = @search
             OR i.itemean = @normalizedSearch

          UNION ALL

          -- باركود الوحدة
          SELECT
            iu.itemean,
            1 AS Priority
          FROM dbo.sys_item_units iu
          WHERE
            iu.barcode = @normalizedSearch
            OR iu.barcode = @search

          UNION ALL

          -- باركود الميزان أو كود الميزان
          SELECT
            sc.itemean,
            2 AS Priority
          FROM dbo.sys_item_scales sc
          WHERE
            sc.barcode = @normalizedSearch
            OR sc.barcode = @search
            OR CONVERT(VARCHAR(50), sc.scale_id) = @search

          UNION ALL

          -- الاسم المطابق تمامًا
          SELECT
            i.itemean,
            3 AS Priority
          FROM dbo.sys_item i
          WHERE
            i.a_name = @search
            OR i.l_name = @search

          UNION ALL

          -- الاسم الذي يبدأ بعبارة البحث
          SELECT
            i.itemean,
            4 AS Priority
          FROM dbo.sys_item i
          WHERE
            i.a_name LIKE @prefix
            OR i.l_name LIKE @prefix

          UNION ALL

          -- البحث الجزئي
          SELECT
            i.itemean,
            5 AS Priority
          FROM dbo.sys_item i
          WHERE
            i.a_name LIKE N'%' + @search + N'%'
            OR i.l_name LIKE N'%' + @search + N'%'
        )

        SELECT TOP (1)
          i.itemean,
          i.a_name AS name,
          i.l_name AS englishName,
          i.IsFinalProduct,
          i.Internal_manufacturing,
          i.Outside_manufacturing,
          i.Material

        FROM SearchResults sr

        INNER JOIN dbo.sys_item i
          ON i.itemean = sr.itemean

        ORDER BY
          sr.Priority,
          i.a_name;
      `);

      if (!result.recordset.length) {
        return res.status(404).json({
          success: false,
          message: "لم يتم العثور على المنتج",
        });
      }

      const item = result.recordset[0];

      // =========================================================
      // 2. جلب الوحدات وأكواد الميزان بالتوازي
      // =========================================================

      const [unitsResult, scalesResult] = await Promise.all([
        pool
          .request()
          .input("itemean", sql.VarChar(50), item.itemean)
          .input("search", sql.NVarChar(250), search)
          .input("normalizedSearch", sql.NVarChar(250), normalizedSearch)
          .query(`
          SELECT
            iu.itemean,
            iu.unit,
            iu.barcode,
            iu.costprice,
            iu.retailprice,
            iu.old_costprice,
            iu.old_retailprice,
            iu.suggested_price,
            iu.wholeprice,
            iu.Whole_cost_price,
            iu.discountvalue,
            u.a_name AS unitName

          FROM dbo.sys_item_units iu

          LEFT JOIN dbo.sys_unit u
            ON u.unit = iu.unit

          WHERE
            iu.itemean = @itemean
            AND (
              iu.barcode = @normalizedSearch
              OR iu.barcode = @search
              OR @search = @itemean

              OR EXISTS (
                SELECT 1
                FROM dbo.sys_item_scales sc
                WHERE
                  sc.itemean = iu.itemean
                  AND sc.unit = iu.unit
                  AND sc.barcode = iu.barcode
                  AND (
                    sc.barcode = @normalizedSearch
                    OR sc.barcode = @search
                    OR CONVERT(VARCHAR(50), sc.scale_id) = @search
                  )
              )

              OR NOT EXISTS (
                SELECT 1
                FROM dbo.sys_item_units exactUnit
                WHERE
                  exactUnit.itemean = @itemean
                  AND (
                    exactUnit.barcode = @normalizedSearch
                    OR exactUnit.barcode = @search
                  )
              )
            )

          ORDER BY iu.unit;
        `),

        pool.request().input("itemean", sql.VarChar(50), item.itemean).query(`
          SELECT
            itemean,
            unit,
            barcode,
            scale_id

          FROM dbo.sys_item_scales

          WHERE itemean = @itemean;
        `),
      ]);

      const units = unitsResult.recordset || [];
      const scales = scalesResult.recordset || [];

      // =========================================================
      // 3. تحديد وحدة الميزان المختارة
      // =========================================================

      const selectedScale =
        scales.find(
          (scale) =>
            toText(scale.scale_id) === search ||
            toText(scale.barcode) === normalizedSearch ||
            toText(scale.barcode) === search,
        ) || {};

      const selectedUnit =
        units.find(
          (unit) =>
            selectedScale.unit != null &&
            String(unit.unit) === String(selectedScale.unit) &&
            (!selectedScale.barcode ||
              toText(unit.barcode) === toText(selectedScale.barcode)),
        ) ||
        units.find(
          (unit) =>
            toText(unit.barcode) === normalizedSearch ||
            toText(unit.barcode) === search,
        ) ||
        units[0] ||
        {};

      // =========================================================
      // 4. تحديد الباركود الفعلي
      // =========================================================

      const selectedBarcode = toText(
        selectedScale.barcode || selectedUnit.barcode,
      );

      // =========================================================
      // 5. جلب الاسم الدقيق من pos_items
      // =========================================================

      let productName = toText(item.name);

      if (selectedBarcode) {
        const posItemResult = await pool
          .request()
          .input("barcode", sql.VarChar(100), selectedBarcode).query(`
          SELECT TOP (1)
            p.a_name AS name

          FROM dbo.pos_items p

          WHERE
            LTRIM(RTRIM(CONVERT(VARCHAR(100), p.barcode))) =
            LTRIM(RTRIM(@barcode))

          ORDER BY
            CASE
              WHEN LTRIM(RTRIM(CONVERT(VARCHAR(100), p.itemean))) =
                   LTRIM(RTRIM(@barcode))
              THEN 0
              ELSE 1
            END;
        `);

        const posItemName = toText(posItemResult.recordset?.[0]?.name);

        if (posItemName) {
          productName = posItemName;
        }
      }

      // =========================================================
      // 6. جلب التكلفة الحالية للمنتج الأساسي
      // =========================================================

      const currentCostResult = await pool
        .request()
        .input("itemean", sql.VarChar(100), toText(item.itemean) || null)
        .input("barcode", sql.VarChar(100), selectedBarcode || null).query(`
        SELECT TOP (1)
          currentCost.UnitCost,
          currentCost.EffectiveDate

        FROM dbo.CostProducts cp

        OUTER APPLY (
          SELECT TOP (1)
            pcc.UnitCost,
            pcc.EffectiveDate

          FROM dbo.ProductCurrentCosts pcc

          WHERE pcc.ProductId = cp.Id

          ORDER BY
            pcc.EffectiveDate DESC,
            pcc.Id DESC
        ) currentCost

        WHERE
          (
            @itemean IS NOT NULL
            AND NULLIF(LTRIM(RTRIM(cp.Itemean)), '') IS NOT NULL
            AND LTRIM(RTRIM(cp.Itemean)) = LTRIM(RTRIM(@itemean))
          )
          OR
          (
            @barcode IS NOT NULL
            AND NULLIF(LTRIM(RTRIM(cp.Barcode)), '') IS NOT NULL
            AND LTRIM(RTRIM(cp.Barcode)) = LTRIM(RTRIM(@barcode))
          )

        ORDER BY
          CASE
            WHEN @itemean IS NOT NULL
              AND LTRIM(RTRIM(cp.Itemean)) = LTRIM(RTRIM(@itemean))
            THEN 0
            ELSE 1
          END,
          cp.Id DESC;
      `);

      const currentCost = currentCostResult.recordset?.[0] || null;

      const savedUnitCost = toNullableNumber(currentCost?.UnitCost);

      // =========================================================
      // 7. تجهيز الاستجابة
      // =========================================================

      return res.json({
        success: true,

        product: {
          ...item,

          name: productName,

          id: item.itemean,

          scaleId: selectedScale.scale_id ?? null,

          barcode: selectedScale.barcode || selectedUnit.barcode || "",

          unit: selectedUnit.unit ?? selectedScale.unit ?? "",

          unitName: selectedUnit.unitName ?? "",

          // تكلفة المنتج الأساسي من ProductCurrentCosts عند توفرها.
          // الخامات تظل على endpoint البحث الخاص بها وتستخدم سعر Retail.
          costprice:
            savedUnitCost !== null
              ? savedUnitCost
              : toNumber(selectedUnit.costprice),

          retailprice: toNumber(selectedUnit.retailprice),

          costDate: currentCost?.EffectiveDate
            ? formatDate(currentCost.EffectiveDate)
            : null,

          units,
          scales,
          suppliers: [],
        },
      });
    } catch (error) {
      return sendError(res, error, "حدث خطأ أثناء البحث عن المنتج");
    }
  }

  /* ------------------------------------------------------------------------ */
  /* Search Manufacturing Materials                                           */
  /* ------------------------------------------------------------------------ */

  static async searchManufacturingMaterials(req, res) {
    try {
      const pool = await getRetailPool();
      const keyword = toText(req.params.keyword);

      if (!keyword) {
        return res.json({
          success: true,
          count: 0,
          products: [],
        });
      }

      const result = await pool
        .request()
        .input("keyword", sql.NVarChar(250), keyword).query(`
        SELECT
          i.itemean,
          i.a_name AS name,
          i.l_name AS englishName,
          i.IsFinalProduct,
          i.Internal_manufacturing,
          i.Outside_manufacturing,
          i.Material

        FROM dbo.sys_item i

        WHERE
          -- مطابقة كاملة لرقم الصنف
          LTRIM(RTRIM(CONVERT(VARCHAR(50), i.itemean))) = @keyword

          -- مطابقة كاملة للباركود
          OR EXISTS (
            SELECT 1
            FROM dbo.sys_item_units iu
            WHERE iu.itemean = i.itemean
              AND LTRIM(RTRIM(iu.barcode)) = @keyword
          )

          OR EXISTS (
            SELECT 1
            FROM dbo.sys_item_scales sc
            WHERE sc.itemean = i.itemean
              AND (
                LTRIM(RTRIM(sc.barcode)) = @keyword
                OR LTRIM(RTRIM(CONVERT(VARCHAR(50), sc.scale_id))) = @keyword
              )
          )

          -- البحث بالاسم يظل متاحًا
          OR i.a_name LIKE N'%' + @keyword + N'%'
          OR i.l_name LIKE N'%' + @keyword + N'%'

        ORDER BY
          CASE
            WHEN LTRIM(RTRIM(CONVERT(VARCHAR(50), i.itemean))) = @keyword
              THEN 0

            WHEN EXISTS (
              SELECT 1
              FROM dbo.sys_item_units iu
              WHERE iu.itemean = i.itemean
                AND LTRIM(RTRIM(iu.barcode)) = @keyword
            )
              THEN 0

            WHEN EXISTS (
              SELECT 1
              FROM dbo.sys_item_scales sc
              WHERE sc.itemean = i.itemean
                AND (
                  LTRIM(RTRIM(sc.barcode)) = @keyword
                  OR LTRIM(RTRIM(CONVERT(VARCHAR(50), sc.scale_id))) = @keyword
                )
            )
              THEN 0

            ELSE 1
          END,
          i.a_name
      `);

      const items = result.recordset || [];

      if (!items.length) {
        return res.json({
          success: true,
          count: 0,
          products: [],
        });
      }

      const itemeans = [
        ...new Set(items.map((item) => toText(item.itemean)).filter(Boolean)),
      ];

      const unitsRequest = pool.request();

      const unitsIn = addInParameters(
        unitsRequest,
        itemeans,
        "unitItemean",
        sql.VarChar(50),
      );

      const unitsResult = await unitsRequest.query(`
      SELECT
        iu.itemean,
        iu.unit,
        iu.barcode,
        iu.costprice,
        iu.retailprice,
        iu.old_costprice,
        iu.old_retailprice,
        iu.suggested_price,
        iu.wholeprice,
        iu.Whole_cost_price,
        iu.discountvalue,
        u.a_name AS unitName

      FROM dbo.sys_item_units iu

      LEFT JOIN dbo.sys_unit u
        ON u.unit = iu.unit

      WHERE iu.itemean IN (${unitsIn.clause})

      ORDER BY iu.itemean, iu.unit
    `);

      const scalesRequest = pool.request();

      const scalesIn = addInParameters(
        scalesRequest,
        itemeans,
        "scaleItemean",
        sql.VarChar(50),
      );

      const scalesResult = await scalesRequest.query(`
      SELECT
        itemean,
        unit,
        barcode,
        scale_id

      FROM dbo.sys_item_scales

      WHERE itemean IN (${scalesIn.clause})

      ORDER BY itemean, scale_id
    `);

      const unitsMap = new Map();
      const scalesMap = new Map();

      for (const unit of unitsResult.recordset || []) {
        const key = toText(unit.itemean);

        if (!unitsMap.has(key)) {
          unitsMap.set(key, []);
        }

        unitsMap.get(key).push(unit);
      }

      for (const scale of scalesResult.recordset || []) {
        const key = toText(scale.itemean);

        if (!scalesMap.has(key)) {
          scalesMap.set(key, []);
        }

        scalesMap.get(key).push(scale);
      }

      const products = items.map((item) => {
        const key = toText(item.itemean);

        const units = unitsMap.get(key) || [];
        const scales = scalesMap.get(key) || [];

        // إظهار الباركود الذي تم البحث به أولاً إن كان مطابقًا.
        const matchedUnit = units.find(
          (unit) => toText(unit.barcode) === keyword,
        );

        const matchedScale = scales.find(
          (scale) =>
            toText(scale.barcode) === keyword ||
            toText(scale.scale_id) === keyword,
        );

        const selectedUnit = matchedUnit || units[0] || null;

        return {
          ...item,

          id: item.itemean,

          units,
          scales,

          barcode:
            matchedUnit?.barcode ||
            matchedScale?.barcode ||
            selectedUnit?.barcode ||
            "",

          unit: selectedUnit?.unit ?? "",
          unitName: selectedUnit?.unitName ?? "",

          costprice: toNumber(selectedUnit?.costprice),
          retailprice: toNumber(selectedUnit?.retailprice),

          suppliers: [],
        };
      });

      return res.json({
        success: true,
        count: products.length,
        products,
      });
    } catch (error) {
      return sendError(res, error, "حدث خطأ أثناء البحث عن خامات التصنيع");
    }
  }

  /* ------------------------------------------------------------------------ */
  /* Get Manufactured Products                                                */
  /* ------------------------------------------------------------------------ */

  static async getManufacturedProducts(req, res) {
    try {
      const pool = await getManagementPool();
      const retailPool = await getRetailPool();

      const result = await pool.request().query(`
        SELECT
          cp.Id AS id,
          cp.ProductCode AS productCode,
          cp.Itemean AS itemean,
          cp.Barcode AS barcode,
          cp.ProductName AS name,
          cp.ProductCategory AS productCategory,
          cp.BaseUnit AS baseUnit,
          cp.IsActive AS isActive,
          cp.Notes AS notes,

          cp.BaseProductBarcode AS baseProductBarcode,
          cp.BaseProductItemean AS baseProductItemean,

          recipe.Id AS recipeId,
          recipe.VersionNumber AS versionNumber,
          recipe.EffectiveDate AS costDate,
          recipe.OutputQuantity AS totalQuantityKg,
          recipe.OutputUnit AS outputUnit,
          recipe.PackagingCostPerKg AS packagingCostPerKg,
          recipe.ManufacturingType AS manufacturingType,
          recipe.ServiceAmount AS serviceAmount,
          recipe.TaxPercentage AS taxPercentage,

          currentCost.TotalCost AS totalCost,
          currentCost.UnitCost AS costPerKg,

          (
            SELECT COUNT(*)
            FROM dbo.ProductRecipeItems ri
            WHERE ri.RecipeId = recipe.Id
          ) AS ingredientCount

        FROM dbo.CostProducts cp

        OUTER APPLY (
          SELECT TOP (1) r.*
          FROM dbo.ProductRecipes r
          WHERE r.ProductId = cp.Id
            AND r.IsActive = 1
          ORDER BY r.VersionNumber DESC, r.Id DESC
        ) recipe

        OUTER APPLY (
          SELECT TOP (1)
            c.TotalCost,
            c.UnitCost,
            c.EffectiveDate
          FROM dbo.ProductCurrentCosts c
          WHERE c.ProductId = cp.Id
          ORDER BY c.EffectiveDate DESC, c.Id DESC
        ) currentCost

        WHERE cp.ProductCategory = 'MANUFACTURED'
          AND cp.IsActive = 1
          AND NOT EXISTS (
            SELECT 1
            FROM dbo.ProductRecipes poultryRecipe
            WHERE poultryRecipe.ProductId = cp.Id
              AND poultryRecipe.IsActive = 1
              AND LOWER(LTRIM(RTRIM(ISNULL(poultryRecipe.ManufacturingType, '')))) = 'poultry'
          )

        ORDER BY
          cp.UpdatedAt DESC,
          cp.CreatedAt DESC
      `);

      const rows = result.recordset || [];

      if (!rows.length) {
        return res.json({
          success: true,
          count: 0,
          products: [],
        });
      }

      const recipeIds = rows
        .map((product) => Number(product.recipeId))
        .filter((id) => Number.isInteger(id) && id > 0);

      const [ingredientsByRecipe, baseProducts] = await Promise.all([
        getRecipeIngredientsBatch(pool, retailPool, recipeIds),

        getBaseProductsBatch(retailPool, rows),
      ]);

      const products = rows.map((product) => {
        const id = Number(product.id);
        const recipeId = product.recipeId ? Number(product.recipeId) : null;

        const ingredients = recipeId
          ? ingredientsByRecipe.get(recipeId) || []
          : [];

        const baseItemean = toText(product.baseProductItemean);
        const baseBarcode = toText(product.baseProductBarcode);

        const baseProduct =
          (baseItemean ? baseProducts.get(`itemean:${baseItemean}`) : null) ||
          (baseBarcode ? baseProducts.get(`barcode:${baseBarcode}`) : null);

        return {
          ...product,

          id,

          recipeId,

          versionNumber: toNumber(product.versionNumber),

          ingredients,
          ingredientCount: ingredients.length,

          totalCost: toNumber(product.totalCost),
          costPerKg: toNumber(product.costPerKg),
          totalQuantityKg: toNumber(product.totalQuantityKg),
          packagingCostPerKg: toNumber(product.packagingCostPerKg),
          manufacturingType: toText(product.manufacturingType),
          serviceAmount: toNumber(product.serviceAmount),
          taxPercentage: toNumber(product.taxPercentage),

          costDate: formatDate(product.costDate),

          baseProductId: baseItemean,
          baseProductName: baseProduct?.name || "",

          baseProductBarcode: baseBarcode,
          baseProductItemean: baseItemean,
        };
      });

      return res.json({
        success: true,
        count: products.length,
        products,
      });
    } catch (error) {
      return sendError(res, error, "حدث خطأ أثناء جلب المنتجات المصنعة");
    }
  }

  /* ------------------------------------------------------------------------ */
  /* Manufactured Products For Cost Report                                    */
  /* ------------------------------------------------------------------------ */

  static async getManufacturedProductsForReport(req, res) {
    try {
      const pool = await getManagementPool();
      const retailPool = await getRetailPool();

      const result = await pool.request().query(`
        SELECT
          cp.Id AS id,
          scaleInfo.scale_id AS productCode,
          retailItem.itemean AS itemean,
          retailItem.barcode AS barcode,
          retailProduct.a_name AS name,
          'MANUFACTURED' AS productCategory,
          retailItem.unit AS baseUnit,
          1 AS isActive,
          recipe.Id AS recipeId,
          recipe.VersionNumber AS versionNumber,
          recipe.EffectiveDate AS costDate,
          recipe.OutputQuantity AS totalQuantityKg,
          recipe.OutputUnit AS outputUnit,
          recipe.PackagingCostPerKg AS packagingCostPerKg,
          recipe.ManufacturingType AS manufacturingType,
          recipe.ServiceAmount AS serviceAmount,
          recipe.TaxPercentage AS taxPercentage,
          currentCost.TotalCost AS totalCost,
          currentCost.UnitCost AS costPerKg,
          (
            SELECT COUNT(*)
            FROM dbo.ProductRecipeItems ri
            WHERE ri.RecipeId = recipe.Id
          ) AS ingredientCount
        FROM dbo.ProductRecipes recipe
        INNER JOIN dbo.CostProducts cp
          ON cp.Id = recipe.ProductId
        OUTER APPLY (
          SELECT TOP (1)
            iu.itemean,
            iu.barcode,
            iu.unit
          FROM dbo.sys_item_units iu
          WHERE NULLIF(LTRIM(RTRIM(CONVERT(VARCHAR(100), cp.Barcode))), '') IS NOT NULL
            AND LTRIM(RTRIM(CONVERT(VARCHAR(100), iu.barcode))) =
                LTRIM(RTRIM(CONVERT(VARCHAR(100), cp.Barcode)))
          ORDER BY iu.unit
        ) retailItem
        LEFT JOIN dbo.sys_item retailProduct
          ON retailProduct.itemean = retailItem.itemean
        OUTER APPLY (
          SELECT TOP (1) sc.scale_id
          FROM dbo.sys_item_scales sc
          WHERE sc.itemean = retailItem.itemean
          ORDER BY sc.scale_id
        ) scaleInfo
        OUTER APPLY (
          SELECT TOP (1)
            c.TotalCost,
            c.UnitCost,
            c.EffectiveDate
          FROM dbo.ProductCurrentCosts c
          WHERE c.ProductId = cp.Id
          ORDER BY c.EffectiveDate DESC, c.Id DESC
        ) currentCost
        WHERE 1 = 1
          AND recipe.IsActive = 1
          AND LOWER(LTRIM(RTRIM(ISNULL(recipe.ManufacturingType, '')))) <> 'poultry'
          AND recipe.Id = (
            SELECT TOP (1) latestRecipe.Id
            FROM dbo.ProductRecipes latestRecipe
            WHERE latestRecipe.ProductId = recipe.ProductId
              AND latestRecipe.IsActive = 1
            ORDER BY latestRecipe.VersionNumber DESC, latestRecipe.Id DESC
          )
        ORDER BY recipe.Id DESC;
      `);

      const rows = result.recordset || [];
      const recipeIds = rows
        .map((row) => Number(row.recipeId))
        .filter((id) => Number.isInteger(id) && id > 0);

      const ingredientsByRecipe = await getRecipeIngredientsBatchForReport(
        pool,
        retailPool,
        recipeIds,
      );

      const products = rows.map((product) => {
        const recipeId = Number(product.recipeId);
        const ingredients = ingredientsByRecipe.get(recipeId) || [];
        return {
          ...product,
          id: Number(product.id),
          productCode: toText(product.productCode),
          itemean: toText(product.itemean),
          barcode: toText(product.barcode),
          name: toText(product.name),
          recipeId,
          versionNumber: toNumber(product.versionNumber),
          ingredients,
          ingredientCount: ingredients.length,
          totalCost: toNumber(product.totalCost),
          costPerKg: toNumber(product.costPerKg),
          totalQuantityKg: toNumber(product.totalQuantityKg),
          packagingCostPerKg: toNumber(product.packagingCostPerKg),
          manufacturingType: toText(product.manufacturingType),
          serviceAmount: toNumber(product.serviceAmount),
          taxPercentage: toNumber(product.taxPercentage),
          costDate: formatDate(product.costDate),
        };
      });

      return res.json({ success: true, count: products.length, products });
    } catch (error) {
      return sendError(res, error, 'حدث خطأ أثناء جلب منتجات تقرير تكلفة التصنيع');
    }
  }

  /* ------------------------------------------------------------------------ */
  /* Get One Manufactured Product                                             */
  /* ------------------------------------------------------------------------ */

  static async getManufacturedProductById(req, res) {
    try {
      const pool = await getManagementPool();
      const retailPool = await getRetailPool();

      const id = Number(req.params.id);

      if (!Number.isInteger(id) || id <= 0) {
        return res.status(400).json({
          success: false,
          message: "رقم المنتج غير صحيح",
        });
      }

      const result = await pool.request().input("id", sql.BigInt, id).query(`
          SELECT
            cp.Id AS id,
            cp.ProductCode AS productCode,
            cp.Itemean AS itemean,
            cp.Barcode AS barcode,
            cp.ProductName AS name,
            cp.ProductCategory AS productCategory,
            cp.BaseUnit AS baseUnit,
            cp.IsActive AS isActive,
            cp.Notes AS notes,

            cp.BaseProductBarcode AS baseProductBarcode,
            cp.BaseProductItemean AS baseProductItemean,

            r.Id AS recipeId,
            r.VersionNumber AS versionNumber,
            r.EffectiveDate AS costDate,
            r.OutputQuantity AS totalQuantityKg,
            r.OutputUnit AS outputUnit,
            r.PackagingCostPerKg AS packagingCostPerKg,
            r.ManufacturingType AS manufacturingType,
            r.ServiceAmount AS serviceAmount,
            r.TaxPercentage AS taxPercentage,
            r.Notes AS recipeNotes,

            c.TotalCost AS totalCost,
            c.UnitCost AS costPerKg

          FROM dbo.CostProducts cp

          OUTER APPLY (
            SELECT TOP (1) *
            FROM dbo.ProductRecipes r
            WHERE r.ProductId = cp.Id
              AND r.IsActive = 1
            ORDER BY r.VersionNumber DESC, r.Id DESC
          ) r

          OUTER APPLY (
            SELECT TOP (1)
              c.TotalCost,
              c.UnitCost,
              c.EffectiveDate
            FROM dbo.ProductCurrentCosts c
            WHERE c.ProductId = cp.Id
            ORDER BY c.EffectiveDate DESC, c.Id DESC
          ) c

          WHERE cp.Id = @id
            AND cp.ProductCategory = 'MANUFACTURED'
            AND cp.IsActive = 1
            AND EXISTS (
              SELECT 1 FROM dbo.ProductRecipes typeCheck
              WHERE typeCheck.ProductId = cp.Id
            )
        `);

      if (!result.recordset.length) {
        return res.status(404).json({
          success: false,
          message: "المنتج المصنع غير موجود",
        });
      }

      const product = result.recordset[0];

      const [ingredients, baseProductResult] = await Promise.all([
        product.recipeId
          ? getRecipeIngredients(pool, retailPool, product.recipeId)
          : Promise.resolve([]),

        retailPool
          .request()
          .input(
            "itemean",
            sql.VarChar(100),
            toText(product.baseProductItemean) || null,
          )
          .input(
            "barcode",
            sql.VarChar(100),
            toText(product.baseProductBarcode) || null,
          ).query(`
            SELECT TOP (1)
              i.itemean,
              i.a_name AS name

            FROM dbo.sys_item i

            WHERE
              (
                @itemean IS NOT NULL
                AND LTRIM(RTRIM(CONVERT(VARCHAR(100), i.itemean))) =
                    LTRIM(RTRIM(@itemean))
              )

              OR

              (
                @barcode IS NOT NULL
                AND EXISTS (
                  SELECT 1
                  FROM dbo.sys_item_units iu
                  WHERE iu.itemean = i.itemean
                    AND LTRIM(RTRIM(iu.barcode)) =
                        LTRIM(RTRIM(@barcode))
                )
              )

              OR

              (
                @barcode IS NOT NULL
                AND EXISTS (
                  SELECT 1
                  FROM dbo.sys_item_scales sc
                  WHERE sc.itemean = i.itemean
                    AND LTRIM(RTRIM(sc.barcode)) =
                        LTRIM(RTRIM(@barcode))
                )
              )

            ORDER BY
              CASE
                WHEN @itemean IS NOT NULL
                  AND LTRIM(RTRIM(CONVERT(VARCHAR(100), i.itemean))) =
                      LTRIM(RTRIM(@itemean))
                THEN 1
                ELSE 2
              END
          `),
      ]);

      const baseProduct = baseProductResult.recordset[0] || null;

      return res.json({
        success: true,

        product: {
          ...product,

          id: Number(product.id),

          recipeId: product.recipeId ? Number(product.recipeId) : null,

          versionNumber: toNumber(product.versionNumber),

          costDate: formatDate(product.costDate),

          totalCost: toNumber(product.totalCost),
          costPerKg: toNumber(product.costPerKg),
          totalQuantityKg: toNumber(product.totalQuantityKg),
          packagingCostPerKg: toNumber(product.packagingCostPerKg),
          manufacturingType: toText(product.manufacturingType),
          serviceAmount: toNumber(product.serviceAmount),
          taxPercentage: toNumber(product.taxPercentage),

          ingredients,
          ingredientCount: ingredients.length,

          baseProductId: toText(product.baseProductItemean),
          baseProductName: baseProduct?.name || "",

          baseProductBarcode: toText(product.baseProductBarcode),
          baseProductItemean: toText(product.baseProductItemean),
        },
      });
    } catch (error) {
      return sendError(res, error, "حدث خطأ أثناء جلب تفاصيل المنتج المصنع");
    }
  }

  /* ------------------------------------------------------------------------ */
  /* Resolve / Create Cost Component                                          */
  /* ------------------------------------------------------------------------ */

  static async resolveComponentProduct(transaction, item) {
    const componentProductId = toNumber(item.componentProductId, 0);

    const itemean = toText(item.itemean);
    const barcode = toText(item.barcode);
    const productCode = toText(item.productCode);
    const productName = toText(item.name);

    if (componentProductId > 0) {
      const existingById = await transaction
        .request()
        .input("id", sql.BigInt, componentProductId).query(`
          SELECT TOP (1)
            Id,
            IsActive
          FROM dbo.CostProducts WITH (UPDLOCK, HOLDLOCK)
          WHERE Id = @id
        `);

      if (existingById.recordset.length) {
        const existingId = existingById.recordset[0].Id;

        if (!existingById.recordset[0].IsActive) {
          await transaction.request().input("id", sql.BigInt, existingId)
            .query(`
              UPDATE dbo.CostProducts
              SET
                IsActive = 1,
                UpdatedAt = SYSDATETIME()
              WHERE Id = @id
            `);
        }

        return existingId;
      }
    }

    const existing = await findExistingComponent(transaction, {
      itemean,
      barcode,
      productCode,
    });

    if (existing) {
      if (!existing.IsActive) {
        await transaction.request().input("id", sql.BigInt, existing.Id).query(`
            UPDATE dbo.CostProducts
            SET
              IsActive = 1,
              UpdatedAt = SYSDATETIME()
            WHERE Id = @id
          `);
      }

      return existing.Id;
    }

    if (!productName) {
      throw new Error(
        `اسم المنتج الأساسي غير موجود. Itemean: ${itemean || "غير متوفر"}`,
      );
    }

    const category = getCategory(item.category);

    if (!category) {
      throw new Error(
        `تصنيف المكون "${item.category}" غير صحيح. التصنيفات المسموح بها: RAW_MATERIAL, PACKED, MANUFACTURED, POULTRY`,
      );
    }

    try {
      const inserted = await transaction
        .request()
        .input("name", sql.NVarChar(250), productName)
        .input("barcode", sql.VarChar(100), barcode || null)
        .input("itemean", sql.VarChar(100), itemean || null)
        .input("productCode", sql.NVarChar(100), productCode || null)
        .input("category", sql.VarChar(20), category)
        .input("exchangeType", sql.VarChar(20), item.exchangeType || null)
        .input("unit", sql.VarChar(20), item.unit || "KG").query(`
          INSERT INTO dbo.CostProducts (
            ProductCode,
            Itemean,
            Barcode,
            ProductName,
            ProductCategory,
            ExchangeType,
            BaseUnit,
            IsActive
          )

          OUTPUT INSERTED.Id

          VALUES (
            @productCode,
            @itemean,
            @barcode,
            @name,
            @category,
            @exchangeType,
            @unit,
            1
          )
        `);

      return inserted.recordset[0].Id;
    } catch (insertError) {
      const errorNumber =
        insertError.number ?? insertError.originalError?.info?.number;

      if (errorNumber === 2601 || errorNumber === 2627) {
        const duplicate = await findExistingComponent(transaction, {
          itemean,
          barcode,
          productCode,
        });

        if (duplicate) {
          if (!duplicate.IsActive) {
            await transaction.request().input("id", sql.BigInt, duplicate.Id)
              .query(`
                UPDATE dbo.CostProducts
                SET
                  IsActive = 1,
                  UpdatedAt = SYSDATETIME()
                WHERE Id = @id
              `);
          }

          return duplicate.Id;
        }
      }

      throw insertError;
    }
  }

  /* ------------------------------------------------------------------------ */
  /* Create / Update Manufactured Product                                     */
  /* ------------------------------------------------------------------------ */

  static async saveManufacturedProduct(req, res) {
    let transaction = null;
    let transactionStarted = false;

    const nullableText = (value) => {
      const text = toText(value);
      return text ? text : null;
    };

    const nullableNumber = (value) => {
      if (value === null || value === undefined || value === "") {
        return null;
      }

      const number = Number(value);
      return Number.isFinite(number) ? number : null;
    };

    const nullableBoolean = (value) => {
      if (value === null || value === undefined || value === "") {
        return null;
      }

      if (typeof value === "boolean") return value;

      return value === 1 || value === "1" || value === "true";
    };

    try {
      const pool = await getManagementPool();
      const retailPool = await getRetailPool();

      transaction = new sql.Transaction(pool);

      const body = req.body || {};

      /* ====================================================================== */
      /* Packaging Cost                                                         */
      /* ====================================================================== */

      const manufacturingType = toText(body.manufacturingType) || "pizza";
      const serviceAmount = Number(body.serviceAmount ?? 0);
      const taxPercentage = Number(body.taxPercentage ?? 0);
      const packagingCostPerKg = Number(body.packagingCostPerKg ?? 0);

      if (!Number.isFinite(packagingCostPerKg) || packagingCostPerKg < 0) {
        return res.status(400).json({
          success: false,
          message: "مبلغ التعبئة الثابت يجب أن يكون رقمًا غير سالب",
        });
      }

      if (!Number.isFinite(serviceAmount) || serviceAmount < 0) {
        return res.status(400).json({ success: false, message: "مبلغ الخدمة يجب أن يكون رقمًا غير سالب" });
      }
      if (!Number.isFinite(taxPercentage) || taxPercentage < 0) {
        return res.status(400).json({ success: false, message: "نسبة الضريبة يجب أن تكون رقمًا غير سالب" });
      }

      /* ====================================================================== */
      /* 1. Product Identifiers                                                 */
      /* ====================================================================== */

      const productCode = toText(body.productCode);
      const submittedBarcode = toText(body.barcode);
      const submittedItemean = toText(body.itemean);

      const retailProduct = await resolveManufacturedRetailProduct(
        retailPool,
        productCode,
        {
          itemean: submittedItemean,
          barcode: submittedBarcode,
        },
      );

      const canonicalProductName = retailProduct.name;
      const canonicalProductCode = retailProduct.productCode;

      const canonicalProductBarcode = retailProduct.barcode || submittedBarcode;

      const canonicalProductItemean = retailProduct.itemean;

      /* ====================================================================== */
      /* 2. Base Product Data                                                   */
      /* ====================================================================== */

      const baseProductId = toText(
        body.baseProductId ??
          body.base_product_id ??
          body.baseProduct?.id ??
          body.baseProduct?.itemean ??
          body.baseProduct?.Itemean ??
          body.base_product?.id ??
          body.base_product?.itemean ??
          body.base_product?.Itemean,
      );

      let baseProductBarcode = toText(
        body.baseProductBarcode ??
          body.base_product_barcode ??
          body.baseProduct?.barcode ??
          body.baseProduct?.Barcode ??
          body.base_product?.barcode ??
          body.base_product?.Barcode,
      );

      let baseProductItemean = toText(
        body.baseProductItemean ??
          body.base_product_itemean ??
          body.baseProduct?.itemean ??
          body.baseProduct?.Itemean ??
          body.base_product?.itemean ??
          body.base_product?.Itemean,
      );

      let baseProductName = toText(
        body.baseProductName ??
          body.base_product_name ??
          body.baseProduct?.name ??
          body.baseProduct?.a_name ??
          body.base_product?.name ??
          body.base_product?.a_name,
      );

      if (baseProductId) {
        const resolvedBaseProduct = await resolveBaseProduct(
          retailPool,
          baseProductId,
        );

        baseProductItemean = resolvedBaseProduct.baseProductItemean;

        baseProductBarcode =
          resolvedBaseProduct.baseProductBarcode || baseProductBarcode;

        baseProductName =
          resolvedBaseProduct.baseProductName || baseProductName;
      } else if (baseProductItemean || baseProductBarcode) {
        const resolvedBaseProduct = await resolveBaseProduct(
          retailPool,
          baseProductItemean || baseProductBarcode,
        );

        baseProductItemean = resolvedBaseProduct.baseProductItemean;

        baseProductBarcode =
          resolvedBaseProduct.baseProductBarcode || baseProductBarcode;

        baseProductName =
          resolvedBaseProduct.baseProductName || baseProductName;
      }

      /* ====================================================================== */
      /* 3. Date, Ingredients and Editing                                       */
      /* ====================================================================== */

      const costDate = toText(body.costDate ?? body.effectiveDate);

      const rawIngredients = Array.isArray(body.ingredients)
        ? body.ingredients
        : [];

      const ingredients = rawIngredients.map((item) => ({
        ...normalizeIngredient(item),

        calculationType: item.calculationType ?? item.calculation_type ?? null,
        packageSize: item.packageSize ?? item.package_size ?? null,
        packageUnit: item.packageUnit ?? item.package_unit ?? null,
        pieceMode: item.pieceMode ?? item.piece_mode ?? null,
        packagePieces: item.packagePieces ?? item.package_pieces ?? null,
        pieceWeight: item.pieceWeight ?? item.piece_weight ?? null,
        pieceWeightUnit: item.pieceWeightUnit ?? item.piece_weight_unit ?? null,
        quantityKg: item.quantityKg ?? item.quantity_kg ?? null,
        totalCost: item.totalCost ?? item.total_cost ?? null,
        priceSource: item.priceSource ?? item.price_source ?? null,
        priceType: item.priceType ?? item.price_type ?? null,

        costDate:
          item.costDate ?? item.ingredientCostDate ?? item.cost_date ?? null,

        isPoultry: item.isPoultry ?? item.is_poultry ?? false,
      }));

      const editingId = Number(req.params.id || body.id || 0);
      const isEditing = editingId > 0;

      /* ====================================================================== */
      /* 4. Validation                                                          */
      /* ====================================================================== */

      if (!canonicalProductName) {
        return res.status(400).json({
          success: false,
          message: "لم يتم العثور على اسم المنتج في قاعدة بيانات Retail",
        });
      }

      if (!canonicalProductItemean) {
        return res.status(400).json({
          success: false,
          message: "لم يتم العثور على Itemean الخاص بالمنتج في Retail",
        });
      }

      if (!canonicalProductBarcode) {
        return res.status(400).json({
          success: false,
          message: "لم يتم العثور على Barcode الخاص بالمنتج في Retail",
        });
      }

      if (
        !costDate ||
        !/^\d{4}-\d{2}-\d{2}$/.test(costDate) ||
        Number.isNaN(Date.parse(`${costDate}T00:00:00`))
      ) {
        return res.status(400).json({
          success: false,
          message: "تاريخ حساب التكلفة غير صحيح",
        });
      }

      if (!ingredients.length) {
        return res.status(400).json({
          success: false,
          message: "أضف مكونًا واحدًا على الأقل قبل الحفظ",
        });
      }

      for (const item of ingredients) {
        if (!item.name && !item.componentProductId) {
          return res.status(400).json({
            success: false,
            message: "يوجد مكون بدون اسم",
          });
        }

        if (item.quantity <= 0 || item.totalCost < 0) {
          return res.status(400).json({
            success: false,
            message: `راجع الكمية والتكلفة للمكون: ${item.name || "غير معروف"}`,
          });
        }

        if (!item.unit) {
          return res.status(400).json({
            success: false,
            message: `وحدة المكون ${item.name} غير محددة`,
          });
        }

        const calculationType = toText(item.calculationType).toLowerCase();

        if (
          !item.isPoultry &&
          calculationType === "weight" &&
          toNumber(item.unitPrice) > 0
        ) {
          if (toNumber(item.packageSize) <= 0 || !toText(item.packageUnit)) {
            return res.status(400).json({
              success: false,
              message: `حدد وزن أو حجم العبوة ووحدتها للمكون: ${item.name}`,
            });
          }
        }

        if (
          !item.isPoultry &&
          calculationType === "volume" &&
          toNumber(item.unitPrice) > 0
        ) {
          if (toNumber(item.packageSize) <= 0 || !toText(item.packageUnit)) {
            return res.status(400).json({
              success: false,
              message: `حدد حجم العبوة ووحدته للمكون: ${item.name}`,
            });
          }
        }

        if (
          !item.isPoultry &&
          calculationType === "piece" &&
          toNumber(item.unitPrice) > 0
        ) {
          if (toNumber(item.packagePieces) <= 0) {
            return res.status(400).json({
              success: false,
              message: `حدد عدد القطع في العبوة للمكون: ${item.name}`,
            });
          }

          const pieceMode = toText(item.pieceMode).toLowerCase();

          if (
            pieceMode === "weight" &&
            (toNumber(item.pieceWeight) <= 0 || !toText(item.pieceWeightUnit))
          ) {
            return res.status(400).json({
              success: false,
              message: `حدد وزن القطعة ووحدته للمكون: ${item.name}`,
            });
          }

          if (pieceMode !== "weight" && pieceMode !== "count") {
            return res.status(400).json({
              success: false,
              message: `طريقة حساب القطع غير صحيحة للمكون: ${item.name}`,
            });
          }
        }
      }

      /* ====================================================================== */
      /* 5. Calculate Product Cost                                              */
      /* ====================================================================== */

      // إجمالي تكلفة الخامات فقط
      const rawMaterialsTotalCost = ingredients.reduce(
        (sum, item) => sum + toNumber(item.totalCost),
        0,
      );

      // إجمالي كمية الإنتاج بدون إضافة أي كمية خاصة بالتعبئة
      const totalQuantity = toNumber(
        body.totalQuantityKg ?? body.outputQuantity,
        ingredients.reduce(
          (sum, item) =>
            sum +
            toNumber(
              item.quantityKg !== null && item.quantityKg !== undefined
                ? item.quantityKg
                : item.quantity,
            ),
          0,
        ),
      );

      if (totalQuantity <= 0) {
        return res.status(400).json({
          success: false,
          message: "إجمالي كمية الإنتاج يجب أن تكون أكبر من صفر",
        });
      }

      if (rawMaterialsTotalCost <= 0) {
        return res.status(400).json({
          success: false,
          message: "إجمالي تكلفة المكونات يجب أن يكون أكبر من صفر",
        });
      }

      // التعبئة والخدمة مبالغ ثابتة تضاف مرة واحدة إلى إجمالي تكلفة المنتج.
      // لا يتم ضرب أي منهما في وزن أو كمية الإنتاج.
      const packagingTotalCost = Math.max(0, toNumber(packagingCostPerKg));
      const serviceTotalCost = Math.max(0, toNumber(serviceAmount));

      // إجمالي التكلفة = الخامات + التعبئة مرة واحدة + الخدمة مرة واحدة.
      // الضريبة مستبعدة من إجمالي التكلفة حاليًا.
      const totalCost =
        rawMaterialsTotalCost + packagingTotalCost + serviceTotalCost;

      // تكلفة الكيلو النهائية = إجمالي تكلفة المنتج / إجمالي كمية الإنتاج.
      const unitCost = totalCost / totalQuantity;

      const legacyProfitMargin = 0;
      const legacySellingPrice = unitCost;

      /* ====================================================================== */
      /* 6. Start Transaction                                                   */
      /* ====================================================================== */

      await transaction.begin();
      transactionStarted = true;

      let productId;

      /* ====================================================================== */
      /* 7. Existing Product / New Product                                      */
      /* ====================================================================== */

      if (isEditing) {
        const existing = await transaction
          .request()
          .input("id", sql.BigInt, editingId).query(`
          SELECT Id
          FROM dbo.CostProducts WITH (UPDLOCK, HOLDLOCK)
          WHERE Id = @id
            AND ProductCategory = 'MANUFACTURED'
            AND IsActive = 1
            AND EXISTS (
              SELECT 1 FROM dbo.ProductRecipes typeCheck
              WHERE typeCheck.ProductId = dbo.CostProducts.Id
            );
        `);

        if (!existing.recordset.length) {
          throw new Error("المنتج المصنع المطلوب تعديله غير موجود");
        }

        productId = existing.recordset[0].Id;

        const duplicateManufactured = await transaction
          .request()
          .input("barcode", sql.VarChar(100), canonicalProductBarcode)
          .input("id", sql.BigInt, editingId).query(`
          SELECT TOP (1)
            Id,
            ProductName,
            Barcode
          FROM dbo.CostProducts WITH (UPDLOCK, HOLDLOCK)
          WHERE NULLIF(LTRIM(RTRIM(Barcode)), '') IS NOT NULL
            AND LTRIM(RTRIM(Barcode)) = LTRIM(RTRIM(@barcode))
            AND ProductCategory = 'MANUFACTURED'
            AND Id <> @id;
        `);

        if (duplicateManufactured.recordset.length) {
          throw new Error(
            `الباركود مستخدم بالفعل في منتج مصنع آخر: ${canonicalProductBarcode}`,
          );
        }

        await transaction
          .request()
          .input("id", sql.BigInt, productId)
          .input("name", sql.NVarChar(250), canonicalProductName)
          .input("productCode", sql.NVarChar(100), canonicalProductCode || null)
          .input("barcode", sql.VarChar(100), canonicalProductBarcode || null)
          .input("itemean", sql.VarChar(100), canonicalProductItemean || null)
          .input(
            "baseProductBarcode",
            sql.VarChar(100),
            baseProductBarcode || null,
          )
          .input(
            "baseProductItemean",
            sql.VarChar(100),
            baseProductItemean || null,
          ).query(`
          UPDATE dbo.CostProducts
          SET
            ProductCode = @productCode,
            Barcode = @barcode,
            Itemean = @itemean,
            ProductName = @name,
            BaseProductBarcode = @baseProductBarcode,
            BaseProductItemean = @baseProductItemean,
            UpdatedAt = SYSDATETIME()
          WHERE Id = @id;
        `);
      } else {
        const existingManufactured = await transaction
          .request()
          .input("barcode", sql.VarChar(100), canonicalProductBarcode).query(`
          SELECT TOP (1)
            Id,
            ProductCategory,
            ProductName,
            Barcode
          FROM dbo.CostProducts WITH (UPDLOCK, HOLDLOCK)
          WHERE NULLIF(LTRIM(RTRIM(Barcode)), '') IS NOT NULL
            AND LTRIM(RTRIM(Barcode)) = LTRIM(RTRIM(@barcode))
            AND ProductCategory = 'MANUFACTURED';
        `);

        if (existingManufactured.recordset.length) {
          throw new Error(
            `باركود المنتج المصنع مسجل بالفعل في قاعدة البيانات: ${canonicalProductBarcode}`,
          );
        }

        const insertedProduct = await transaction
          .request()
          .input("name", sql.NVarChar(250), canonicalProductName)
          .input("productCode", sql.NVarChar(100), canonicalProductCode || null)
          .input("barcode", sql.VarChar(100), canonicalProductBarcode || null)
          .input("itemean", sql.VarChar(100), canonicalProductItemean || null)
          .input(
            "baseProductBarcode",
            sql.VarChar(100),
            baseProductBarcode || null,
          )
          .input(
            "baseProductItemean",
            sql.VarChar(100),
            baseProductItemean || null,
          ).query(`
          INSERT INTO dbo.CostProducts (
            ProductCode,
            Itemean,
            Barcode,
            ProductName,
            ProductCategory,
            BaseUnit,
            BaseProductBarcode,
            BaseProductItemean,
            IsActive
          )
          OUTPUT INSERTED.Id
          VALUES (
            @productCode,
            @itemean,
            @barcode,
            @name,
            'MANUFACTURED',
            'KG',
            @baseProductBarcode,
            @baseProductItemean,
            1
          );
        `);

        productId = insertedProduct.recordset[0].Id;
      }

      /* ====================================================================== */
      /* 8. Get Existing Recipe                                                 */
      /* ====================================================================== */

      const previousRecipeResult = await transaction
        .request()
        .input("productId", sql.BigInt, productId)
        .input("manufacturingType", sql.NVarChar(100), manufacturingType).query(`
        SELECT TOP (1)
          Id,
          VersionNumber,
          IsActive
        FROM dbo.ProductRecipes WITH (UPDLOCK, HOLDLOCK)
        WHERE ProductId = @productId
          AND ManufacturingType = @manufacturingType
        ORDER BY
          CASE WHEN IsActive = 1 THEN 0 ELSE 1 END,
          VersionNumber DESC,
          Id DESC;
      `);

      const existingRecipe = previousRecipeResult.recordset[0] || null;

      const previousCurrentCost = await transaction
        .request()
        .input("productId", sql.BigInt, productId).query(`
        SELECT TOP (1)
          Id,
          UnitCost
        FROM dbo.ProductCurrentCosts WITH (UPDLOCK, HOLDLOCK)
        WHERE ProductId = @productId
        ORDER BY EffectiveDate DESC, Id DESC;
      `);

      const previousUnitCost =
        previousCurrentCost.recordset[0]?.UnitCost ?? null;

      const previousLegacySellingPrice = previousUnitCost;

      /* ====================================================================== */
      /* 9. Resolve Components                                                  */
      /* ====================================================================== */

      const resolvedIngredients = [];

      for (let index = 0; index < ingredients.length; index += 1) {
        const item = ingredients[index];

        const componentProductId =
          await processedMealsManufacturingCostController.resolveComponentProduct(
            transaction,
            item,
          );

        resolvedIngredients.push({
          ...item,
          componentProductId,
          sortOrder: index,
        });
      }

      /* ====================================================================== */
      /* 10. Update Existing Recipe OR Create First Recipe                     */
      /* ====================================================================== */

      let recipeId;
      let recipeVersion;

      if (existingRecipe) {
        recipeId = existingRecipe.Id;
        recipeVersion = toNumber(existingRecipe.VersionNumber, 1);

        await transaction
          .request()
          .input("recipeId", sql.BigInt, recipeId)
          .input("effectiveDate", sql.Date, costDate)
          .input("outputQuantity", sql.Decimal(18, 3), totalQuantity)
          .input("outputUnit", sql.VarChar(20), body.outputUnit || "KG")
          .input("packagingCostPerKg", sql.Decimal(18, 6), packagingCostPerKg)
          .input("manufacturingType", sql.NVarChar(100), manufacturingType)
          .input("serviceAmount", sql.Decimal(18, 2), serviceAmount)
          .input("taxPercentage", sql.Decimal(9, 4), taxPercentage)
          .input("notes", sql.NVarChar(1000), body.notes || null).query(`
          UPDATE dbo.ProductRecipes
          SET
            EffectiveDate = @effectiveDate,
            OutputQuantity = @outputQuantity,
            OutputUnit = @outputUnit,
            PackagingCostPerKg = @packagingCostPerKg,
            ManufacturingType = @manufacturingType,
            ServiceAmount = @serviceAmount,
            TaxPercentage = @taxPercentage,
            Notes = @notes,
            IsActive = 1
          WHERE Id = @recipeId;
        `);

        await transaction
          .request()
          .input("productId", sql.BigInt, productId)
          .input("recipeId", sql.BigInt, recipeId).query(`
          UPDATE dbo.ProductRecipes
          SET IsActive = 0
          WHERE ProductId = @productId
            AND Id <> @recipeId
            AND IsActive = 1;
        `);

        await transaction.request().input("recipeId", sql.BigInt, recipeId)
          .query(`
          DELETE FROM dbo.ProductRecipeItems
          WHERE RecipeId = @recipeId;
        `);
      } else {
        const recipeResult = await transaction
          .request()
          .input("productId", sql.BigInt, productId)
          .input("version", sql.Int, 1)
          .input("effectiveDate", sql.Date, costDate)
          .input("outputQuantity", sql.Decimal(18, 3), totalQuantity)
          .input("outputUnit", sql.VarChar(20), body.outputUnit || "KG")
          .input("packagingCostPerKg", sql.Decimal(18, 6), packagingCostPerKg)
          .input("manufacturingType", sql.NVarChar(100), manufacturingType)
          .input("serviceAmount", sql.Decimal(18, 2), serviceAmount)
          .input("taxPercentage", sql.Decimal(9, 4), taxPercentage)
          .input("notes", sql.NVarChar(1000), body.notes || null)
          .input("createdBy", sql.Int, getUserId(req)).query(`
          INSERT INTO dbo.ProductRecipes (
            ProductId,
            ManufacturingType,
            VersionNumber,
            EffectiveDate,
            OutputQuantity,
            OutputUnit,
            PackagingCostPerKg,
            ServiceAmount,
            TaxPercentage,
            IsActive,
            Notes,
            CreatedBy
          )
          OUTPUT INSERTED.Id
          VALUES (
            @productId,
            @manufacturingType,
            @version,
            @effectiveDate,
            @outputQuantity,
            @outputUnit,
            @packagingCostPerKg,
            @serviceAmount,
            @taxPercentage,
            1,
            @notes,
            @createdBy
          );
        `);

        recipeId = recipeResult.recordset[0].Id;
        recipeVersion = 1;
      }

      /* ====================================================================== */
      /* 11. Insert Recipe Items INCLUDING PACKAGE DATA                         */
      /* ====================================================================== */

      for (const item of resolvedIngredients) {
        const calculationType = nullableText(item.calculationType);
        const packageSize = nullableNumber(item.packageSize);
        const packageUnit = nullableText(item.packageUnit);
        const unitPrice = nullableNumber(item.unitPrice);
        const pieceMode = nullableText(item.pieceMode);
        const packagePieces = nullableNumber(item.packagePieces);
        const pieceWeight = nullableNumber(item.pieceWeight);
        const pieceWeightUnit = nullableText(item.pieceWeightUnit);
        const quantityKg = nullableNumber(item.quantityKg);
        const ingredientTotalCost = nullableNumber(item.totalCost);
        const priceSource = nullableText(item.priceSource);
        const rawPriceType = toText(item.priceType).toLowerCase();
        const priceType = ["sale", "cost"].includes(rawPriceType) ? rawPriceType : null;
        const ingredientCostDate = toText(item.costDate || costDate);
        const isPoultry = nullableBoolean(item.isPoultry);

        await transaction
          .request()
          .input("recipeId", sql.BigInt, recipeId)
          .input("componentProductId", sql.BigInt, item.componentProductId)
          .input("quantity", sql.Decimal(18, 6), item.quantity)
          .input("unit", sql.VarChar(20), item.unit)
          .input("supplierId", sql.Int, item.supplierId ?? null)
          .input("sortOrder", sql.Int, item.sortOrder)
          .input("notes", sql.NVarChar(500), item.notes || null)
          .input("calculationType", sql.VarChar(20), calculationType)
          .input("packageSize", sql.Decimal(18, 6), packageSize)
          .input("packageUnit", sql.VarChar(20), packageUnit)
          .input("unitPrice", sql.Decimal(18, 6), unitPrice)
          .input("pieceMode", sql.VarChar(20), pieceMode)
          .input("packagePieces", sql.Decimal(18, 6), packagePieces)
          .input("pieceWeight", sql.Decimal(18, 6), pieceWeight)
          .input("pieceWeightUnit", sql.VarChar(20), pieceWeightUnit)
          .input("quantityKg", sql.Decimal(18, 6), quantityKg)
          .input("totalCost", sql.Decimal(18, 6), ingredientTotalCost)
          .input("priceSource", sql.NVarChar(100), priceSource)
          .input("priceType", sql.VarChar(10), priceType)
          .input("costDate", sql.Date, ingredientCostDate || null)
          .input("isPoultry", sql.Bit, isPoultry).query(`
          INSERT INTO dbo.ProductRecipeItems (
            RecipeId,
            ComponentProductId,
            Quantity,
            Unit,
            SupplierId,
            SortOrder,
            Notes,
            CalculationType,
            PackageSize,
            PackageUnit,
            UnitPrice,
            PieceMode,
            PackagePieces,
            PieceWeight,
            PieceWeightUnit,
            QuantityKg,
            TotalCost,
            PriceSource,
            PriceType,
            CostDate,
            IsPoultry
          )
          VALUES (
            @recipeId,
            @componentProductId,
            @quantity,
            @unit,
            @supplierId,
            @sortOrder,
            @notes,
            @calculationType,
            @packageSize,
            @packageUnit,
            @unitPrice,
            @pieceMode,
            @packagePieces,
            @pieceWeight,
            @pieceWeightUnit,
            @quantityKg,
            @totalCost,
            @priceSource,
            @priceType,
            @costDate,
            @isPoultry
          );
        `);
      }

      /* ====================================================================== */
      /* 12. Insert Cost History                                                */
      /* ====================================================================== */

      const historyResult = await transaction
        .request()
        .input("productId", sql.BigInt, productId)
        .input("recipeId", sql.BigInt, recipeId)
        .input("totalCost", sql.Decimal(18, 3), totalCost)
        .input("outputQuantity", sql.Decimal(18, 3), totalQuantity)
        .input("unitCost", sql.Decimal(18, 3), unitCost)
        .input("profitMargin", sql.Decimal(9, 3), legacyProfitMargin)
        .input("sellingPrice", sql.Decimal(18, 3), legacySellingPrice)
        .input("previousUnitCost", sql.Decimal(18, 3), previousUnitCost)
        .input(
          "previousSellingPrice",
          sql.Decimal(18, 3),
          previousLegacySellingPrice,
        )
        .input("effectiveDate", sql.Date, costDate)
        .input(
          "changeReason",
          sql.VarChar(30),
          isEditing ? "RECIPE_CHANGED" : "MANUAL",
        )
        .input("createdBy", sql.Int, getUserId(req)).query(`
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
          ChangeReason,
          CreatedBy
        )
        OUTPUT INSERTED.Id
        VALUES (
          @productId,
          @recipeId,
          @totalCost,
          @outputQuantity,
          @unitCost,
          @profitMargin,
          @sellingPrice,
          @previousUnitCost,
          @previousSellingPrice,
          @effectiveDate,
          @changeReason,
          @createdBy
        );
      `);

      const historyId = historyResult.recordset[0].Id;

      /* ====================================================================== */
      /* 13. Insert Calculation Snapshots                                       */
      /* ====================================================================== */

      for (const item of resolvedIngredients) {
        const usageUnitCost =
          item.quantity > 0
            ? toNumber(item.totalCost) / toNumber(item.quantity)
            : 0;

        await transaction
          .request()
          .input("historyId", sql.BigInt, historyId)
          .input("componentProductId", sql.BigInt, item.componentProductId)
          .input("supplierId", sql.Int, item.supplierId ?? null)
          .input("quantity", sql.Decimal(18, 6), item.quantity)
          .input("unit", sql.VarChar(20), item.unit)
          .input("unitCost", sql.Decimal(18, 3), usageUnitCost)
          .input("totalCost", sql.Decimal(18, 3), item.totalCost).query(`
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

      /* ====================================================================== */
      /* 14. Update Current Cost                                                */
      /* ====================================================================== */

      await transaction
        .request()
        .input("productId", sql.BigInt, productId)
        .input("recipeId", sql.BigInt, recipeId)
        .input("totalCost", sql.Decimal(18, 3), totalCost)
        .input("outputQuantity", sql.Decimal(18, 3), totalQuantity)
        .input("unitCost", sql.Decimal(18, 3), unitCost)
        .input("profitMargin", sql.Decimal(9, 3), legacyProfitMargin)
        .input("sellingPrice", sql.Decimal(18, 3), legacySellingPrice)
        .input("effectiveDate", sql.Date, costDate).query(`
        DECLARE @currentCostId BIGINT;

        SELECT TOP (1)
          @currentCostId = Id
        FROM dbo.ProductCurrentCosts WITH (UPDLOCK, HOLDLOCK)
        WHERE ProductId = @productId
        ORDER BY EffectiveDate DESC, Id DESC;

        IF @currentCostId IS NOT NULL
        BEGIN
          UPDATE dbo.ProductCurrentCosts
          SET
            RecipeId = @recipeId,
            TotalCost = @totalCost,
            OutputQuantity = @outputQuantity,
            UnitCost = @unitCost,
            ProfitMargin = @profitMargin,
            SellingPrice = @sellingPrice,
            EffectiveDate = @effectiveDate,
            UpdatedAt = SYSDATETIME()
          WHERE Id = @currentCostId;
        END
        ELSE
        BEGIN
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
            @profitMargin,
            @sellingPrice,
            @effectiveDate
          );
        END;
      `);

      /* ====================================================================== */
      /* 15. Commit                                                             */
      /* ====================================================================== */

      await transaction.commit();
      transactionStarted = false;

      return res.status(isEditing ? 200 : 201).json({
        success: true,

        message: isEditing
          ? "تم تحديث المنتج والوصفة الحالية بنجاح"
          : "تم حفظ المنتج المصنع وتكلفته بنجاح",

        product: {
          id: Number(productId),

          productCode: canonicalProductCode,
          barcode: canonicalProductBarcode,
          itemean: canonicalProductItemean,

          baseProductId: baseProductItemean || baseProductId,

          baseProductName,
          baseProductBarcode,
          baseProductItemean,

          recipeId: Number(recipeId),
          versionNumber: recipeVersion,

          name: canonicalProductName,
          costDate,

          totalQuantityKg: totalQuantity,
          totalCost,
          costPerKg: unitCost,
          packagingCostPerKg,
          manufacturingType,
          serviceAmount,
          taxPercentage,

          ingredientCount: ingredients.length,
          ingredientsCount: ingredients.length,
        },
      });
    } catch (error) {
      if (transactionStarted && transaction) {
        try {
          await transaction.rollback();
        } catch (rollbackError) {
          console.error("Manufacturing transaction rollback:", rollbackError);
        }
      }

      console.error("saveManufacturedProduct:", error);

      const isValidationError =
        error.message?.includes("غير موجودة") ||
        error.message?.includes("غير موجود") ||
        error.message?.includes("غير صحيح") ||
        error.message?.includes("غير محدد") ||
        error.message?.includes("بدون اسم") ||
        error.message?.includes("تصنيف المكون") ||
        error.message?.includes("مسجل بالفعل") ||
        error.message?.includes("مستخدم بالفعل") ||
        error.message?.includes("مطلوب") ||
        error.message?.includes("كود الميزان") ||
        error.message?.includes("Itemean أو Barcode") ||
        error.message?.includes("حدد وزن") ||
        error.message?.includes("حدد حجم") ||
        error.message?.includes("حدد عدد") ||
        error.message?.includes("طريقة حساب القطع");

      return res.status(isValidationError ? 400 : 500).json({
        success: false,

        message: error.message || "حدث خطأ أثناء حفظ المنتج المصنع",

        ...(process.env.NODE_ENV !== "production"
          ? { error: error.message }
          : {}),
      });
    }
  }

  /* ------------------------------------------------------------------------ */
  /* Delete Manufactured Product                                              */
  /* ------------------------------------------------------------------------ */

  static async deleteManufacturedProduct(req, res) {
    let tx;

    try {
      const pool = await getManagementPool();
      const id = Number(req.params.id);

      if (!Number.isSafeInteger(id) || id <= 0) {
        return res.status(400).json({
          success: false,
          message: "رقم المنتج غير صحيح",
        });
      }

      tx = new sql.Transaction(pool);
      await tx.begin();

      try {
        /* ------------------------------------------------------------ */
        /* التأكد من وجود المنتج المصنع                                  */
        /* ------------------------------------------------------------ */

        const productResult = await new sql.Request(tx).input(
          "id",
          sql.BigInt,
          id,
        ).query(`
          SELECT Id
          FROM dbo.CostProducts
          WHERE Id = @id
            AND ProductCategory = 'MANUFACTURED'
            AND EXISTS (
              SELECT 1 FROM dbo.ProductRecipes typeCheck
              WHERE typeCheck.ProductId = dbo.CostProducts.Id
            );
        `);

        if (!productResult.recordset.length) {
          await tx.rollback();
          tx = null;

          return res.status(404).json({
            success: false,
            message: "المنتج المصنع غير موجود",
          });
        }

        /* ------------------------------------------------------------ */
        /* منع حذف المنتج لو مستخدم في وصفة منتج آخر                    */
        /* ------------------------------------------------------------ */

        const usageResult = await new sql.Request(tx).input(
          "id",
          sql.BigInt,
          id,
        ).query(`
          SELECT COUNT(*) AS UsageCount
          FROM dbo.ProductRecipeItems ri
          INNER JOIN dbo.ProductRecipes r
            ON r.Id = ri.RecipeId
          WHERE ri.ComponentProductId = @id
            AND r.ProductId <> @id;
        `);

        if (Number(usageResult.recordset[0].UsageCount) > 0) {
          await tx.rollback();
          tx = null;

          return res.status(409).json({
            success: false,
            message: "لا يمكن حذف المنتج لأنه مستخدم كمكوّن في وصفة منتج آخر",
          });
        }

        /* ------------------------------------------------------------ */
        /* حذف تفاصيل حسابات التكلفة المرتبطة بتاريخ المنتج             */
        /* ------------------------------------------------------------ */

        await new sql.Request(tx).input("id", sql.BigInt, id).query(`
          DELETE ci
          FROM dbo.ProductCostCalculationItems ci
          INNER JOIN dbo.ProductCostHistory h
            ON h.Id = ci.ProductCostHistoryId
          WHERE h.ProductId = @id;
        `);

        /* ------------------------------------------------------------ */
        /* حذف التكلفة الحالية                                          */
        /* ------------------------------------------------------------ */

        await new sql.Request(tx).input("id", sql.BigInt, id).query(`
          DELETE FROM dbo.ProductCurrentCosts
          WHERE ProductId = @id;
        `);

        /* ------------------------------------------------------------ */
        /* حذف تاريخ التكلفة                                            */
        /* ------------------------------------------------------------ */

        await new sql.Request(tx).input("id", sql.BigInt, id).query(`
          DELETE FROM dbo.ProductCostHistory
          WHERE ProductId = @id;
        `);

        /* ------------------------------------------------------------ */
        /* حذف مكونات وصفات المنتج نفسه                                 */
        /* ------------------------------------------------------------ */

        await new sql.Request(tx).input("id", sql.BigInt, id).query(`
          DELETE ri
          FROM dbo.ProductRecipeItems ri
          INNER JOIN dbo.ProductRecipes r
            ON r.Id = ri.RecipeId
          WHERE r.ProductId = @id;
        `);

        /* ------------------------------------------------------------ */
        /* حذف وصفات المنتج                                             */
        /* ------------------------------------------------------------ */

        await new sql.Request(tx).input("id", sql.BigInt, id).query(`
          DELETE FROM dbo.ProductRecipes
          WHERE ProductId = @id;
        `);

        /* ------------------------------------------------------------ */
        /* حذف هوامش الربح الخاصة بالمنتج                               */
        /* ------------------------------------------------------------ */

        await new sql.Request(tx).input("id", sql.BigInt, id).query(`
          DELETE FROM dbo.ProductProfitMargins
          WHERE ProductId = @id;
        `);

        /* ------------------------------------------------------------ */
        /* حذف المنتج المصنع                                            */
        /* ------------------------------------------------------------ */

        const deleteResult = await new sql.Request(tx).input(
          "id",
          sql.BigInt,
          id,
        ).query(`
          DELETE FROM dbo.CostProducts
          WHERE Id = @id
            AND ProductCategory = 'MANUFACTURED';

          SELECT @@ROWCOUNT AS affectedRows;
        `);

        if (!deleteResult.recordset[0]?.affectedRows) {
          throw new Error("تعذر حذف المنتج المصنع");
        }

        /* ------------------------------------------------------------ */
        /* تأكيد العملية                                                */
        /* ------------------------------------------------------------ */

        await tx.commit();
        tx = null;

        return res.json({
          success: true,
          message: "تم حذف المنتج المصنع وتكاليفه ووصفاته وهوامش أرباحه بنجاح",
          deletedId: id,
        });
      } catch (error) {
        if (tx) {
          try {
            await tx.rollback();
          } catch (rollbackError) {
            console.error(
              "Delete manufactured product rollback error:",
              rollbackError,
            );
          }

          tx = null;
        }

        throw error;
      }
    } catch (error) {
      console.error("Delete manufactured product error:", error);

      return sendError(res, error, "حدث خطأ أثناء حذف المنتج المصنع");
    }
  }

  static async softDeleteManufacturedProduct(req, res) {
    try {
      const pool = await getManagementPool();
      const id = Number(req.params.id);

      if (!Number.isInteger(id) || id <= 0) {
        return res.status(400).json({
          success: false,
          message: "رقم المنتج غير صحيح",
        });
      }

      const result = await pool.request().input("id", sql.BigInt, id).query(`
          UPDATE dbo.CostProducts
          SET
            IsActive = 0,
            UpdatedAt = SYSDATETIME()
          WHERE Id = @id
            AND ProductCategory = 'MANUFACTURED'
            AND IsActive = 1
            AND EXISTS (
              SELECT 1 FROM dbo.ProductRecipes typeCheck
              WHERE typeCheck.ProductId = dbo.CostProducts.Id
            );

          SELECT @@ROWCOUNT AS affectedRows;
        `);

      if (!result.recordset[0]?.affectedRows) {
        return res.status(404).json({
          success: false,
          message: "المنتج غير موجود أو تم حذفه بالفعل",
        });
      }

      return res.json({
        success: true,
        message:
          "تم إلغاء تفعيل المنتج المصنع مع الاحتفاظ بسجل التكلفة والوصفات",
      });
    } catch (error) {
      return sendError(res, error, "حدث خطأ أثناء حذف المنتج المصنع");
    }
  }
  /* ------------------------------------------------------------------------ */
  /* Get Shared Data                                                          */
  /* ------------------------------------------------------------------------ */
  static async bulkUpdateManufacturedTaxPercentage(req, res) {
    try {
      const rawTaxPercentage = req.body?.taxPercentage;
      const taxPercentage = Number(rawTaxPercentage);

      if (
        rawTaxPercentage === undefined ||
        rawTaxPercentage === null ||
        rawTaxPercentage === "" ||
        !Number.isFinite(taxPercentage) ||
        taxPercentage < 0
      ) {
        return res.status(400).json({
          success: false,
          message: "نسبة الضريبة يجب أن تكون رقمًا صحيحًا ولا تقل عن صفر",
        });
      }

      const pool = await getManagementPool();
      const result = await pool
        .request()
        .input("taxPercentage", sql.Decimal(9, 4), taxPercentage)
        .query(`
          DECLARE @UpdatedRecipes TABLE (Id BIGINT);

          ;WITH EligibleRecipes AS (
            SELECT
              recipe.Id,
              ROW_NUMBER() OVER (
                PARTITION BY recipe.ProductId
                ORDER BY recipe.VersionNumber DESC, recipe.Id DESC
              ) AS RowNumber
            FROM dbo.ProductRecipes recipe
            INNER JOIN dbo.CostProducts product
              ON product.Id = recipe.ProductId
            WHERE
              product.ProductCategory = 'MANUFACTURED'
              AND product.IsActive = 1
              AND recipe.IsActive = 1
              AND LOWER(LTRIM(RTRIM(ISNULL(recipe.ManufacturingType, '')))) <> 'poultry'
              AND NOT EXISTS (
                SELECT 1
                FROM dbo.ProductRecipes poultryRecipe
                WHERE poultryRecipe.ProductId = product.Id
                  AND poultryRecipe.IsActive = 1
                  AND LOWER(LTRIM(RTRIM(ISNULL(poultryRecipe.ManufacturingType, '')))) = 'poultry'
              )
          )
          UPDATE recipe
          SET recipe.TaxPercentage = @taxPercentage
          OUTPUT INSERTED.Id INTO @UpdatedRecipes (Id)
          FROM dbo.ProductRecipes recipe
          INNER JOIN EligibleRecipes eligible
            ON eligible.Id = recipe.Id
           AND eligible.RowNumber = 1;

          SELECT COUNT(*) AS updatedCount
          FROM @UpdatedRecipes;
        `);

      const updatedCount = Number(result.recordset?.[0]?.updatedCount || 0);

      return res.json({
        success: true,
        message: "تم تحديث نسبة الضريبة للمنتجات المصنعة غير الدواجن",
        taxPercentage,
        updatedCount,
      });
    } catch (error) {
      return sendError(
        res,
        error,
        "تعذر تحديث نسبة الضريبة للمنتجات المصنعة",
      );
    }
  }

  static async getSharedData(req, res) {
    try {
      // كل الجداول الإدارية موجودة في retail حسب هيكل قاعدة البيانات عندك.
      const db = await getManagementPool();
      const retail = await getRetailPool();

      const [
        exchangeRows,
        factorRows,
        costRows,
        supplierRows,
        poultryRows,
        overrideRows,
        productSupplierRows,
      ] = await Promise.all([
        /* Daily Exchanges */

        db.request().query(`
          SELECT
            Id,
            ExchangeDate,
            WhitePrice,
            BaladiPrice
          FROM dbo.DailyExchanges
          ORDER BY ExchangeDate DESC
        `),

        /* Supplier Factors
           BaseAdditionalAmount موجود في SupplierFactorProducts
           وليس SupplierFactors.
        */

        db.request().query(`
          SELECT
            sf.Id AS PeriodId,
            sf.SupplierId,
            sf.StartDate,
            sf.EndDate,

            sfp.ProductId,
            cp.Barcode,
            cp.Itemean,

            sfp.BaseFactor,
            sfp.BaseAdditionalAmount,
            sfp.HighestFactor,
            sfp.ExchangeType

          FROM dbo.SupplierFactors sf

          INNER JOIN dbo.SupplierFactorProducts sfp
            ON sfp.SupplierFactorId = sf.Id

          INNER JOIN dbo.CostProducts cp
            ON cp.Id = sfp.ProductId
        `),

        /* Supplier Product Costs */

        db.request().query(`
          SELECT
            spc.SupplierId,
            spc.ProductId,

            cp.Barcode,
            cp.Itemean,

            spc.ExchangeId,
            spc.ExchangePrice,
            spc.HighestFactor,
            spc.AdditionalAmount,
            spc.CostPrice,
            spc.EffectiveDate,

            sfp.ExchangeType

          FROM dbo.SupplierProductCosts spc

          INNER JOIN dbo.CostProducts cp
            ON cp.Id = spc.ProductId

          LEFT JOIN dbo.SupplierFactors sf
            ON sf.SupplierId = spc.SupplierId
            AND sf.StartDate <= spc.EffectiveDate
            AND (
              sf.EndDate IS NULL
              OR sf.EndDate >= spc.EffectiveDate
            )

          LEFT JOIN dbo.SupplierFactorProducts sfp
            ON sfp.SupplierFactorId = sf.Id
            AND sfp.ProductId = spc.ProductId
        `),

        /* Suppliers From Retail */

        retail.request().query(`
          SELECT
            supplierno AS id,
            a_name AS name
          FROM dbo.sys_supplier
          WHERE status = 1
        `),

        /* Poultry Products */

        db.request().query(`
          SELECT
            Id,
            ProductCode,
            Itemean,
            Barcode,
            ProductName,
            ProductCategory,
            ExchangeType,
            BaseUnit

          FROM dbo.CostProducts

          WHERE IsActive = 1
            AND (
              ProductCategory = 'POULTRY'
              OR ProductName LIKE N'%دجاج%'
              OR ProductName LIKE N'%فراخ%'
              OR ProductName LIKE N'%دواجن%'
            )
        `),

        /* Branch Overrides
           AdditionalAmount موجود في SupplierFactorBranchOverrides.
        */

        db.request().query(`
          SELECT
            sfo.SupplierFactorProductId,
            sfo.BranchId,
            sfo.Factor,
            sfo.AdditionalAmount,

            sf.SupplierId,
            sfp.SupplierFactorId,
            sfp.ProductId,

            cp.Barcode,
            cp.Itemean

          FROM dbo.SupplierFactorBranchOverrides sfo

          INNER JOIN dbo.SupplierFactorProducts sfp
            ON sfp.Id = sfo.SupplierFactorProductId

          INNER JOIN dbo.SupplierFactors sf
            ON sf.Id = sfp.SupplierFactorId

          INNER JOIN dbo.CostProducts cp
            ON cp.Id = sfp.ProductId
        `),

        /* Product Suppliers */

        db.request().query(`
          SELECT
            cps.ProductId,
            cps.SupplierId,
            cps.IsPreferred

          FROM dbo.CostProductSuppliers cps

          INNER JOIN dbo.CostProducts cp
            ON cp.Id = cps.ProductId

          WHERE cps.IsActive = 1

          ORDER BY
            cps.ProductId,
            cps.IsPreferred DESC
        `),
      ]);

      /* -------------------------------------------------------------------- */
      /* Supplier Names                                                       */
      /* -------------------------------------------------------------------- */

      const supplierNames = new Map(
        supplierRows.recordset.map((row) => [String(row.id), toText(row.name)]),
      );

      const getSharedSupplierName = (supplierId) =>
        supplierNames.get(String(supplierId)) || `مورد ${supplierId}`;

      /* -------------------------------------------------------------------- */
      /* Exchanges                                                            */
      /* -------------------------------------------------------------------- */

      const exchangeById = new Map();

      const exchanges = exchangeRows.recordset.map((row) => {
        const exchange = {
          id: Number(row.Id),
          date: formatDate(row.ExchangeDate),

          whitePrice: toNumber(row.WhitePrice),
          baladiPrice: toNumber(row.BaladiPrice),

          supplierPrices: {},
        };

        exchangeById.set(exchange.id, exchange);

        return exchange;
      });

      /* -------------------------------------------------------------------- */
      /* Supplier Factors                                                     */
      /* -------------------------------------------------------------------- */

      const supplierMap = new Map();

      for (const row of factorRows.recordset) {
        const supplierId = String(row.SupplierId);

        if (!supplierMap.has(supplierId)) {
          supplierMap.set(supplierId, {
            id: supplierId,
            name: getSharedSupplierName(supplierId),
            periods: [],
          });
        }

        const supplier = supplierMap.get(supplierId);

        let period = supplier.periods.find(
          (item) => Number(item.id) === Number(row.PeriodId),
        );

        if (!period) {
          period = {
            id: Number(row.PeriodId),

            startDate: formatDate(row.StartDate),
            endDate: formatDate(row.EndDate),

            // المبلغ الإضافي أصبح خاصًا بكل منتج.
            productFactors: {},
            productAdditionalAmounts: {},

            overrides: {},
            factorProductIds: {},
            exchangeTypes: {},
          };

          supplier.periods.push(period);
        }

        const itemean = toText(row.Itemean);
        const barcode = toText(row.Barcode);

        const productKey = itemean
          ? `itemean:${itemean}`
          : barcode
            ? `barcode:${barcode}`
            : "";

        if (!productKey) continue;

        period.productFactors[productKey] = toNumber(
          row.HighestFactor ?? row.BaseFactor,
        );

        period.productAdditionalAmounts[productKey] = toNumber(
          row.BaseAdditionalAmount,
        );

        period.factorProductIds[productKey] = Number(row.ProductId);

        period.exchangeTypes[productKey] =
          String(row.ExchangeType || "WHITE").toUpperCase() === "BALADI"
            ? "baladi"
            : "white";
      }

      /* -------------------------------------------------------------------- */
      /* Branch Overrides                                                     */
      /* -------------------------------------------------------------------- */

      for (const row of overrideRows.recordset) {
        const supplier = supplierMap.get(String(row.SupplierId));

        if (!supplier) continue;

        const period = supplier.periods.find(
          (item) => Number(item.id) === Number(row.SupplierFactorId),
        );

        if (!period) continue;

        const itemean = toText(row.Itemean);
        const barcode = toText(row.Barcode);

        const productKey = itemean
          ? `itemean:${itemean}`
          : barcode
            ? `barcode:${barcode}`
            : "";

        if (!productKey) continue;

        if (!period.overrides[productKey]) {
          period.overrides[productKey] = {};
        }

        period.overrides[productKey][String(row.BranchId)] = {
          factor: toNumber(row.Factor),
          additionalAmount: toNumber(row.AdditionalAmount),
        };
      }

      /* -------------------------------------------------------------------- */
      /* Supplier Stock Prices                                                */
      /* -------------------------------------------------------------------- */

      const stockPrices = costRows.recordset.map((row) => {
        const itemean = toText(row.Itemean);
        const barcode = toText(row.Barcode);

        return {
          supplierId: String(row.SupplierId),

          supplierName: getSharedSupplierName(row.SupplierId),

          productId: itemean ? `itemean:${itemean}` : `barcode:${barcode}`,

          costProductId: Number(row.ProductId),

          exchangeId: Number(row.ExchangeId),

          exchangePrice: toNumber(row.ExchangePrice),
          highestFactor: toNumber(row.HighestFactor),

          additionalAmount: toNumber(row.AdditionalAmount),

          costPrice: toNumber(row.CostPrice),

          effectiveDate: formatDate(row.EffectiveDate),

          type:
            String(row.ExchangeType || "WHITE").toUpperCase() === "BALADI"
              ? "baladi"
              : "white",
        };
      });

      for (const row of stockPrices) {
        const exchange = exchangeById.get(row.exchangeId);

        if (!exchange) continue;

        if (!exchange.supplierPrices[row.supplierId]) {
          exchange.supplierPrices[row.supplierId] = {};
        }

        exchange.supplierPrices[row.supplierId][row.type] = row.exchangePrice;
      }

      /* -------------------------------------------------------------------- */
      /* Product Suppliers                                                    */
      /* -------------------------------------------------------------------- */

      const productSuppliersMap = new Map();

      for (const row of productSupplierRows.recordset) {
        const productId = Number(row.ProductId);
        const supplierId = Number(row.SupplierId);

        if (!productSuppliersMap.has(productId)) {
          productSuppliersMap.set(productId, []);
        }

        productSuppliersMap.get(productId).push({
          supplierId,

          supplierName: getSharedSupplierName(supplierId),

          isPreferred: Boolean(row.IsPreferred),
        });
      }

      /* -------------------------------------------------------------------- */
      /* Poultry Products                                                     */
      /* -------------------------------------------------------------------- */

      const poultryProducts = poultryRows.recordset.map((row) => {
        const itemean = toText(row.Itemean);
        const barcode = toText(row.Barcode);

        const exchangeType = toText(row.ExchangeType).toUpperCase();

        const poultryType =
          exchangeType === "BALADI" || /بلدي/.test(row.ProductName || "")
            ? "baladi"
            : "white";

        return {
          id: barcode || itemean || String(row.Id),

          productId: Number(row.Id),

          productCode: row.ProductCode || "",
          barcode,
          itemean,

          name: row.ProductName,

          category: "POULTRY",
          productCategory: row.ProductCategory,

          isPoultry: true,

          exchangeType,
          poultryType,

          unit: row.BaseUnit || "كيلو",

          suppliers: productSuppliersMap.get(Number(row.Id)) || [],
        };
      });

      /* -------------------------------------------------------------------- */
      /* Final Response                                                       */
      /* -------------------------------------------------------------------- */

      return res.json({
        success: true,

        data: {
          exchanges,

          supplierFactors: {
            suppliers: [...supplierMap.values()],
            stockPrices,
          },

          poultryProducts,

          suppliers: supplierRows.recordset.map((supplier) => ({
            id: String(supplier.id),
            name: toText(supplier.name),
          })),
        },
      });
    } catch (error) {
      return sendError(
        res,
        error,
        "تعذر تحميل بيانات البورصة ومعاملات الموردين",
      );
    }
  }
}

export default processedMealsManufacturingCostController;
