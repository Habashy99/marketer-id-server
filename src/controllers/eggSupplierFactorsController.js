import { retailPoolPromise, sql } from "../config/db.js";
import { nextcloudConfig } from "../config/nextcloud.js";

/* -------------------------------------------------------------------------- */
/* Helpers                                                                    */
/* -------------------------------------------------------------------------- */

const normalizeId = (value) => String(value ?? "").trim();

const normalizeText = (value) =>
  String(value ?? "")
    .trim()
    .replace(/\s+/g, " ")
    .toLowerCase();

const getProductKey = (product) => {
  const itemean = normalizeId(product?.itemean);
  if (itemean) return `itemean:${itemean}`;

  const barcode = normalizeId(product?.barcode);
  if (barcode) return `barcode:${barcode}`;

  const name = normalizeText(product?.name ?? product?.ProductName);
  if (name) return `name:${name}`;

  return `legacy:${normalizeId(product?.id ?? product?.ProductId)}`;
};

const getPreviousDate = (value) => {
  const date = new Date(`${value}T00:00:00.000Z`);
  date.setUTCDate(date.getUTCDate() - 1);
  return date.toISOString().slice(0, 10);
};

const isValidDate = (value) => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(value || ""))) return false;

  const date = new Date(`${value}T00:00:00.000Z`);

  return (
    !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value
  );
};

const getFileExtension = (name = "") =>
  String(name).split(".").pop()?.toLowerCase() || "";

const sanitizeFileName = (value = "") =>
  String(value)
    .trim()
    .replace(/[\\/:*?"<>|]/g, "-")
    .replace(/\s+/g, "_");

const ALLOWED_EXTENSIONS = ["jpg", "jpeg", "png", "webp", "pdf", "xls", "xlsx"];

const MAX_ATTACHMENT_SIZE = 20 * 1024 * 1024;

const CALCULATION_METHODS = ["AMOUNT_THEN_FACTOR", "FACTOR_THEN_AMOUNT"];

const normalizeCalculationMethod = (value) =>
  String(value ?? "")
    .trim()
    .toUpperCase() === "FACTOR_THEN_AMOUNT"
    ? "FACTOR_THEN_AMOUNT"
    : "AMOUNT_THEN_FACTOR";

const isValidCalculationMethod = (value) => CALCULATION_METHODS.includes(value);

/*
  توحيد نوع البورصة:
  AVERAGE / متوسط  => AVERAGE
  DESERT  / صحراوي => DESERT
  CITRO   / سيترو  => CITRO

  يتم إرجاع null إذا كانت القيمة غير معروفة،
  حتى لا يتم تحويل قيمة غير صحيحة إلى صحراوي دون علمنا.
*/
const normalizeExchangeMarketType = (value) => {
  const market = String(value ?? "")
    .trim()
    .toUpperCase();

  const marketMap = {
    AVERAGE: "AVERAGE",
    متوسط: "AVERAGE",

    DESERT: "DESERT",
    صحراوي: "DESERT",

    CITRO: "CITRO",
    سيترو: "CITRO",
  };

  return marketMap[market] || null;
};

const getProductExchangeMarket = (product) => {
  const possibleValues = [
    product?.exchangeMarketType,
    product?.productExchangeMarket,
    product?.marketType,
    product?.exchangeMarket,
    product?.ExchangeMarketType,
  ];

  for (const value of possibleValues) {
    if (value === undefined || value === null || value === "") {
      continue;
    }

    const normalized = normalizeExchangeMarketType(value);

    if (normalized) return normalized;
  }

  return null;
};

const normalizeAdditionalAmount = (value, defaultValue = 0) => {
  if (value === undefined || value === null || value === "") {
    return defaultValue;
  }

  const amount = Number(value);

  return Number.isFinite(amount) ? amount : null;
};

const normalizeFactor = (value, defaultValue = null) => {
  if (value === undefined || value === null || value === "") {
    return defaultValue;
  }

  const factor = Number(value);

  return Number.isFinite(factor) && factor > 0 ? factor : null;
};

const calculateSupplierCost = ({
  exchangePrice,
  additionalAmount,
  factor,
  calculationMethod,
}) => {
  const price = Number(exchangePrice);
  const amount = Number(additionalAmount ?? 0);
  const multiplier = Number(factor);

  if (![price, amount, multiplier].every(Number.isFinite)) {
    return null;
  }

  const result =
    normalizeCalculationMethod(calculationMethod) === "FACTOR_THEN_AMOUNT"
      ? price * multiplier + amount
      : (price + amount) * multiplier;

  return Math.round((result + Number.EPSILON) * 10000) / 10000;
};

/* -------------------------------------------------------------------------- */
/* Cost Recalculation                                                         */
/* -------------------------------------------------------------------------- */

const runRecalculationAfterSave = async () => ({
  recalculationFailed: false,
  recalculation: null,
});

const getSaveMessage = (normalMessage) => normalMessage;

/* -------------------------------------------------------------------------- */
/* Nextcloud                                                                  */
/* -------------------------------------------------------------------------- */

function getNextcloudHeaders() {
  return {
    Authorization: nextcloudConfig.authorization,
  };
}

const getSupplierFactorsRootFolder = () =>
  [nextcloudConfig.rootFolder, "SupplierFactors"].filter(Boolean).join("/");

const getWebDavUrl = (relativePath = "") => {
  const baseUrl = nextcloudConfig.webDavUrl.replace(/\/+$/, "");

  const encodedPath = relativePath
    .split("/")
    .filter(Boolean)
    .map(encodeURIComponent)
    .join("/");

  return encodedPath ? `${baseUrl}/${encodedPath}` : baseUrl;
};

const ensureNextcloudDirectories = async (relativeDirectory) => {
  const headers = getNextcloudHeaders();

  let currentPath = "";

  for (const part of relativeDirectory.split("/").filter(Boolean)) {
    currentPath = currentPath ? `${currentPath}/${part}` : part;

    const response = await fetch(getWebDavUrl(currentPath), {
      method: "MKCOL",
      headers,
    });

    if (![201, 405].includes(response.status)) {
      const body = await response.text().catch(() => "");

      throw new Error(
        `Nextcloud directory creation failed: ${response.status} ${response.statusText} ${body}`,
      );
    }
  }
};

const uploadToNextcloud = async ({
  supplierId,
  fileName,
  buffer,
  mimeType,
}) => {
  const directory = `${getSupplierFactorsRootFolder()}/${supplierId}`;

  const relativePath = `${directory}/${fileName}`;

  await ensureNextcloudDirectories(directory);

  const response = await fetch(getWebDavUrl(relativePath), {
    method: "PUT",
    headers: {
      ...getNextcloudHeaders(),
      "Content-Type": mimeType || "application/octet-stream",
    },
    body: buffer,
  });

  if (![200, 201, 204].includes(response.status)) {
    const body = await response.text().catch(() => "");

    throw new Error(
      `Nextcloud upload failed: ${response.status} ${response.statusText} ${body}`,
    );
  }

  return relativePath;
};

const deleteFromNextcloud = async (relativePath) => {
  if (!relativePath) return;

  try {
    const response = await fetch(getWebDavUrl(relativePath), {
      method: "DELETE",
      headers: getNextcloudHeaders(),
    });

    if (![200, 202, 204, 404].includes(response.status)) {
      const body = await response.text().catch(() => "");

      console.error(
        "Nextcloud delete failed:",
        response.status,
        response.statusText,
        body,
      );
    }
  } catch (error) {
    console.error("Nextcloud delete error:", error);
  }
};

/* -------------------------------------------------------------------------- */
/* Database Helpers                                                           */
/* -------------------------------------------------------------------------- */

const getSupplierProducts = async (supplierId = null) => {
  const pool = await retailPoolPromise;

  const request = pool.request();

  let supplierFilter = "";

  if (supplierId !== null) {
    request.input("supplierId", sql.Int, Number(supplierId));

    supplierFilter = "AND cps.SupplierId = @supplierId";
  }

  const result = await request.query(`
    SELECT
      cps.SupplierId,
      cp.Id AS ProductId,
      cp.Itemean,
      cp.Barcode,
      cp.ProductName,
      cp.BaseUnit,
      COALESCE(cp.ExchangeType, 'WHITE') AS ExchangeType
    FROM dbo.CostProductSuppliers cps
    INNER JOIN dbo.CostProducts cp
      ON cp.Id = cps.ProductId
    WHERE
      cps.IsActive = 1
      AND cp.IsActive = 1
      AND cp.ProductCategory = 'EGG'
      ${supplierFilter}
    ORDER BY cp.ProductName;
  `);

  return result.recordset;
};

const getActiveRetailSuppliers = async () => {
  const pool = await retailPoolPromise;

  const result = await pool.request().query(`
    SELECT
      supplierno AS id,
      LTRIM(RTRIM(a_name)) AS name
    FROM dbo.sys_supplier
    WHERE status = 1
    ORDER BY a_name;
  `);

  return result.recordset;
};

/** HighestFactor is retained for compatibility; actual cost uses factor + amount together. */
const recalculateHighestFactor = async (request, periodId, productId) => {
  request.input("periodId", sql.BigInt, periodId);
  request.input("productId", sql.BigInt, productId);

  await request.query(`
    UPDATE sfp
    SET
      HighestFactor = CASE
        WHEN ISNULL(overrides.MaxFactor, sfp.BaseFactor) > sfp.BaseFactor
          THEN overrides.MaxFactor
        ELSE sfp.BaseFactor
      END,
      UpdatedAt = SYSDATETIME()
    FROM dbo.SupplierFactorProducts sfp
    OUTER APPLY (
      SELECT MAX(sfb.Factor) AS MaxFactor
      FROM dbo.SupplierFactorBranchOverrides sfb
      WHERE sfb.SupplierFactorProductId = sfp.Id
    ) overrides
    WHERE
      sfp.SupplierFactorId = @periodId
      AND sfp.ProductId = @productId;
  `);
};

/* -------------------------------------------------------------------------- */
/* Controller                                                                 */
/* -------------------------------------------------------------------------- */

class EggSupplierFactorsController {
  /* ------------------------------------------------------------------------ */
  /* Get Branches                                                             */
  /* ------------------------------------------------------------------------ */

  static async getBranches(req, res) {
    try {
      const pool = await retailPoolPromise;

      const result = await pool.request().query(`
        SELECT
          branch AS id,
          LTRIM(RTRIM(a_name)) AS name,
          LTRIM(RTRIM(l_name)) AS englishName
        FROM dbo.sys_branch
        WHERE warehouse = 1
        ORDER BY branch;
      `);

      return res.status(200).json({
        success: true,
        count: result.recordset.length,
        branches: result.recordset,
      });
    } catch (error) {
      console.error("Egg egg supplier factors branches error:", error);

      return res.status(500).json({
        success: false,
        message: "حدث خطأ أثناء جلب الفروع",
      });
    }
  }

  /* ------------------------------------------------------------------------ */
  /* Get Suppliers                                                            */
  /* ------------------------------------------------------------------------ */

  static async getSuppliers(req, res) {
    try {
      const [retailSuppliers, products] = await Promise.all([
        getActiveRetailSuppliers(),
        getSupplierProducts(),
      ]);

      const supplierMap = new Map();

      for (const supplier of retailSuppliers) {
        supplierMap.set(normalizeId(supplier.id), {
          id: normalizeId(supplier.id),
          name: supplier.name,
          products: [],
        });
      }

      for (const product of products) {
        const supplier = supplierMap.get(normalizeId(product.SupplierId));

        if (!supplier) continue;

        supplier.products.push({
          id: product.ProductId,
          productId: product.ProductId,

          key: getProductKey({
            itemean: product.Itemean,
            barcode: product.Barcode,
            name: product.ProductName,
          }),

          itemean: normalizeId(product.Itemean),
          barcode: normalizeId(product.Barcode),
          name: product.ProductName,
          unitName: product.BaseUnit,
          type: String(product.ExchangeType).toLowerCase(),
        });
      }

      const suppliers = Array.from(supplierMap.values())
        .filter((supplier) => supplier.products.length > 0)
        .sort((a, b) => a.name.localeCompare(b.name, "ar"));

      return res.status(200).json({
        success: true,
        suppliers,
      });
    } catch (error) {
      console.error("Get egg supplier factors suppliers error:", error);

      return res.status(500).json({
        success: false,
        message: "حدث خطأ أثناء جلب الموردين والمنتجات",
      });
    }
  }

  /* ------------------------------------------------------------------------ */
  /* Get All Data                                                             */
  /* ------------------------------------------------------------------------ */

  static async getData(req, res) {
    try {
      const pool = await retailPoolPromise;

      const selectedDate = String(req.query.date || "");

      const exchangePromise = isValidDate(selectedDate)
        ? pool.request().input("exchangeDate", sql.Date, selectedDate).query(`
              WITH RankedPrices AS (
                SELECT
                  exchange_type_id AS exchangeId,
                  egg_type AS eggType,
                  price,
                  ROW_NUMBER() OVER (
                    PARTITION BY exchange_type_id, egg_type
                    ORDER BY saved_at DESC, id DESC
                  ) AS rn
                FROM dbo.EggExchangePriceHistory
                WHERE exchange_date = @exchangeDate
              )
              SELECT
                exchangeId,
                eggType,
                price
              FROM RankedPrices
              WHERE rn = 1;
            `)
        : Promise.resolve({
            recordset: [],
          });

      const [
        retailSuppliers,
        products,
        periodsResult,
        factorsResult,
        overridesResult,
        attachmentsResult,
        exchangeResult,
      ] = await Promise.all([
        getActiveRetailSuppliers(),

        getSupplierProducts(),

        pool.request().query(`
            SELECT
              Id,
              SupplierId,
              StartDate,
              EndDate,
              Notes,
              CreatedAt,
              UpdatedAt
            FROM dbo.SupplierFactors
            ORDER BY SupplierId, StartDate DESC;
          `),

        pool.request().query(`
          SELECT
            sfp.Id AS SupplierFactorProductId,
            sfp.SupplierFactorId,
            sfp.ProductId,
            sfp.BaseFactor,
            sfp.BaseAdditionalAmount,
            sfp.HighestFactor,
            sfp.ExchangeType,
            sfp.ExchangeMarketType,
            sfp.CalculationMethod,
            cp.Itemean,
            cp.Barcode,
            cp.ProductName,
            cp.BaseUnit
          FROM dbo.SupplierFactorProducts sfp
          INNER JOIN dbo.CostProducts cp
            ON cp.Id = sfp.ProductId;
        `),

        pool.request().query(`
          SELECT
            sfb.SupplierFactorProductId,
            sfb.BranchId,
            sfb.Factor,
            sfb.AdditionalAmount,
            sfp.SupplierFactorId,
            sfp.ProductId
          FROM dbo.SupplierFactorBranchOverrides sfb
          INNER JOIN dbo.SupplierFactorProducts sfp
            ON sfp.Id = sfb.SupplierFactorProductId;
        `),

        pool.request().query(`
            SELECT
              SupplierFactorId,
              OriginalName,
              StoredName,
              MimeType,
              FileSize,
              WebDavPath
            FROM dbo.SupplierFactorAttachments;
          `),

        exchangePromise,
      ]);

      /* ------------------------- Supplier Map ----------------------------- */

      const supplierMap = new Map();

      for (const supplier of retailSuppliers) {
        supplierMap.set(normalizeId(supplier.id), {
          id: normalizeId(supplier.id),
          name: supplier.name,
          products: [],
          periods: [],
        });
      }

      /* ------------------------- Products --------------------------------- */

      const productMapBySupplier = new Map();

      for (const product of products) {
        const supplierId = normalizeId(product.SupplierId);

        const supplier = supplierMap.get(supplierId);

        if (!supplier) continue;

        const item = {
          id: product.ProductId,
          productId: product.ProductId,

          key: getProductKey({
            itemean: product.Itemean,
            barcode: product.Barcode,
            name: product.ProductName,
          }),

          itemean: normalizeId(product.Itemean),
          barcode: normalizeId(product.Barcode),
          name: product.ProductName,
          unitName: product.BaseUnit,
          type: String(product.ExchangeType).toLowerCase(),
        };

        supplier.products.push(item);

        productMapBySupplier.set(`${supplierId}:${product.ProductId}`, item);
      }

      /* ------------------------- Periods ---------------------------------- */

      const periodMap = new Map();

      for (const row of periodsResult.recordset) {
        const supplierId = normalizeId(row.SupplierId);

        const supplier = supplierMap.get(supplierId);

        if (!supplier) continue;

        const period = {
          id: row.Id,
          supplierId,

          startDate: row.StartDate
            ? new Date(row.StartDate).toISOString().slice(0, 10)
            : null,

          endDate: row.EndDate
            ? new Date(row.EndDate).toISOString().slice(0, 10)
            : null,

          notes: row.Notes || "",

          productFactors: {},
          productAdditionalAmounts: {},
          productCalculationMethods: {},
          productTypes: {},
          productExchangeMarkets: {},
          overrides: {},
          additionalAmountOverrides: {},

          productsSnapshot: supplier.products.map((product) => ({
            ...product,
          })),

          attachment: null,
        };

        supplier.periods.push(period);

        periodMap.set(String(row.Id), period);
      }

      /* ------------------------- Product Factors -------------------------- */

      const periodProductMap = new Map();

      for (const row of factorsResult.recordset) {
        const period = periodMap.get(String(row.SupplierFactorId));

        if (!period) continue;

        const product = productMapBySupplier.get(
          `${period.supplierId}:${row.ProductId}`,
        );

        if (!product) continue;

        period.productFactors[product.key] = Number(row.BaseFactor);

        period.productAdditionalAmounts[product.key] = Number(
          row.BaseAdditionalAmount ?? 0,
        );

        period.productCalculationMethods[product.key] =
          normalizeCalculationMethod(row.CalculationMethod);

        period.productTypes[product.key] = String(
          row.ExchangeType || "WHITE",
        ).toLowerCase();

        period.productExchangeMarkets[product.key] =
          normalizeExchangeMarketType(row.ExchangeMarketType) || "DESERT";

        periodProductMap.set(String(row.SupplierFactorProductId), {
          period,
          product,
        });
      }

      /* ------------------------- Branch Overrides ------------------------- */

      for (const row of overridesResult.recordset) {
        const item = periodProductMap.get(String(row.SupplierFactorProductId));

        if (!item) continue;

        const { period, product } = item;

        const branchId = String(row.BranchId);

        if (!period.overrides[product.key]) {
          period.overrides[product.key] = {};
        }

        if (!period.additionalAmountOverrides[product.key]) {
          period.additionalAmountOverrides[product.key] = {};
        }

        period.overrides[product.key][branchId] = Number(row.Factor);

        period.additionalAmountOverrides[product.key][branchId] = Number(
          row.AdditionalAmount ?? 0,
        );
      }

      /* ------------------------- Attachments ------------------------------ */

      const attachmentMap = new Map();

      for (const attachment of attachmentsResult.recordset) {
        attachmentMap.set(String(attachment.SupplierFactorId), attachment);
      }

      for (const [periodId, period] of periodMap) {
        const attachment = attachmentMap.get(periodId);

        if (attachment) {
          period.attachment = {
            originalName: attachment.OriginalName,
            fileName: attachment.StoredName,
            size: Number(attachment.FileSize),
            type: attachment.MimeType,
            extension: getFileExtension(attachment.OriginalName),
          };
        }
      }

      /* ------------------------- Final Suppliers -------------------------- */

      const suppliers = Array.from(supplierMap.values())
        .filter((supplier) => supplier.products.length > 0)
        .sort((a, b) => a.name.localeCompare(b.name, "ar"));

      /* ------------------------- Market Exchange -------------------------- */

      const marketExchange = isValidDate(selectedDate)
        ? {
            date: selectedDate,

            prices: Object.fromEntries(
              exchangeResult.recordset.map((row) => [
                `${String(row.eggType).toUpperCase()}_${row.exchangeId}`,
                Number(row.price),
              ]),
            ),
          }
        : null;

      return res.status(200).json({
        success: true,
        suppliers,
        marketExchange,
      });
    } catch (error) {
      console.error("Get egg supplier factors data error:", error);

      return res.status(500).json({
        success: false,
        message: "حدث خطأ أثناء جلب بيانات معاملات الموردين",
      });
    }
  }

  /* ------------------------------------------------------------------------ */
  /* Create Period                                                            */
  /* ------------------------------------------------------------------------ */

  static async createPeriod(req, res) {
    let uploadedPath = null;
    let transaction = null;

    try {
      const supplierId = Number(req.body.supplierId);
      const startDate = String(req.body.startDate || "");
      const file = req.file;

      if (!Number.isInteger(supplierId) || supplierId <= 0) {
        return res.status(400).json({
          success: false,
          message: "معرّف المورد غير صحيح",
        });
      }

      if (!isValidDate(startDate)) {
        return res.status(400).json({
          success: false,
          message: "تاريخ بداية الفترة غير صحيح",
        });
      }

      if (!file) {
        return res.status(400).json({
          success: false,
          message: "يجب إرفاق ملف للفترة الجديدة",
        });
      }

      const extension = getFileExtension(file.originalname);

      if (!ALLOWED_EXTENSIONS.includes(extension)) {
        return res.status(400).json({
          success: false,
          message: "نوع الملف غير مسموح",
        });
      }

      if (!file.size || file.size > MAX_ATTACHMENT_SIZE) {
        return res.status(400).json({
          success: false,
          message: "حجم الملف غير مقبول. الحد الأقصى 20 MB",
        });
      }

      const [supplier, products] = await Promise.all([
        (async () => {
          const pool = await retailPoolPromise;

          const result = await pool
            .request()
            .input("supplierId", sql.Int, supplierId).query(`
              SELECT TOP (1)
                supplierno AS id,
                LTRIM(RTRIM(a_name)) AS name
              FROM dbo.sys_supplier
              WHERE
                supplierno = @supplierId
                AND status = 1;
            `);

          return result.recordset[0] || null;
        })(),

        getSupplierProducts(supplierId),
      ]);

      if (!supplier) {
        return res.status(404).json({
          success: false,
          message: "المورد غير موجود أو غير مفعل",
        });
      }

      if (!products.length) {
        return res.status(400).json({
          success: false,
          message: "لا توجد منتجات مرتبطة بهذا المورد",
        });
      }

      const storedName = `${sanitizeFileName(
        supplier.name,
      )}_${startDate}.${extension}`;

      uploadedPath = await uploadToNextcloud({
        supplierId,
        fileName: storedName,
        buffer: file.buffer,
        mimeType: file.mimetype,
      });

      const pool = await retailPoolPromise;

      transaction = new sql.Transaction(pool);

      await transaction.begin();

      const request = new sql.Request(transaction);

      request
        .input("supplierId", sql.Int, supplierId)
        .input("startDate", sql.Date, startDate)
        .input("endDate", sql.Date, getPreviousDate(startDate))
        .input("originalName", sql.NVarChar(255), file.originalname)
        .input("storedName", sql.NVarChar(255), storedName)
        .input("mimeType", sql.NVarChar(150), file.mimetype)
        .input("fileSize", sql.BigInt, file.size)
        .input("webDavPath", sql.NVarChar(1000), uploadedPath);

      const latestResult = await request.query(`
        SELECT TOP (1)
          Id,
          StartDate
        FROM dbo.SupplierFactors WITH (UPDLOCK, HOLDLOCK)
        WHERE SupplierId = @supplierId
        ORDER BY StartDate DESC, Id DESC;
      `);

      const latestPeriod = latestResult.recordset[0] || null;

      if (
        latestPeriod &&
        startDate <= new Date(latestPeriod.StartDate).toISOString().slice(0, 10)
      ) {
        await transaction.rollback();

        transaction = null;

        await deleteFromNextcloud(uploadedPath);

        uploadedPath = null;

        return res.status(400).json({
          success: false,
          message: "تاريخ بداية الفترة الجديدة يجب أن يكون بعد بداية آخر فترة",
        });
      }

      if (latestPeriod) {
        request.input("previousPeriodId", sql.BigInt, latestPeriod.Id);

        await request.query(`
          UPDATE dbo.SupplierFactors
          SET
            EndDate = @endDate,
            UpdatedAt = SYSDATETIME()
          WHERE Id = @previousPeriodId;
        `);
      }

      const insertResult = await request.query(`
        INSERT INTO dbo.SupplierFactors (
          SupplierId,
          StartDate,
          EndDate,
          CreatedAt
        )
        OUTPUT INSERTED.Id
        VALUES (
          @supplierId,
          @startDate,
          NULL,
          SYSDATETIME()
        );
      `);

      const periodId = insertResult.recordset[0].Id;

      /* ------------------------- Copy Previous Period --------------------- */

      if (latestPeriod) {
        request.input("newPeriodId", sql.BigInt, periodId);

        await request.query(`
          INSERT INTO dbo.SupplierFactorProducts (
            SupplierFactorId,
            ProductId,
            BaseFactor,
            BaseAdditionalAmount,
            HighestFactor,
            ExchangeType,
            ExchangeMarketType,
            CalculationMethod,
            CreatedAt
          )
          SELECT
            @newPeriodId,
            ProductId,
            BaseFactor,
            ISNULL(BaseAdditionalAmount, 0),
            BaseFactor,
            ExchangeType,
            ExchangeMarketType,
            ISNULL(
              CalculationMethod,
              'AMOUNT_THEN_FACTOR'
            ),
            SYSDATETIME()
          FROM dbo.SupplierFactorProducts
          WHERE SupplierFactorId = @previousPeriodId;

          INSERT INTO dbo.SupplierFactorBranchOverrides (
            SupplierFactorProductId,
            BranchId,
            Factor,
            AdditionalAmount,
            CreatedAt
          )
          SELECT
            newSfp.Id,
            oldOverride.BranchId,
            oldOverride.Factor,
            ISNULL(oldOverride.AdditionalAmount, 0),
            SYSDATETIME()
          FROM dbo.SupplierFactorBranchOverrides oldOverride
          INNER JOIN dbo.SupplierFactorProducts oldSfp
            ON oldSfp.Id = oldOverride.SupplierFactorProductId
          INNER JOIN dbo.SupplierFactorProducts newSfp
            ON newSfp.SupplierFactorId = @newPeriodId
            AND newSfp.ProductId = oldSfp.ProductId
          WHERE oldSfp.SupplierFactorId = @previousPeriodId;
        `);
      }

      /* ------------------------- Save Attachment -------------------------- */

      request.input("attachmentPeriodId", sql.BigInt, periodId);

      await request.query(`
        INSERT INTO dbo.SupplierFactorAttachments (
          SupplierFactorId,
          OriginalName,
          StoredName,
          MimeType,
          FileSize,
          WebDavPath
        )
        VALUES (
          @attachmentPeriodId,
          @originalName,
          @storedName,
          @mimeType,
          @fileSize,
          @webDavPath
        );
      `);

      await transaction.commit();

      transaction = null;
      uploadedPath = null;

      const recalculation = await runRecalculationAfterSave();

      return res.status(201).json({
        success: true,

        message: getSaveMessage("تم إنشاء الفترة ورفع المرفق بنجاح"),

        ...recalculation,

        period: {
          id: periodId,
          supplierId,
          startDate,
          endDate: null,

          attachment: {
            originalName: file.originalname,
            fileName: storedName,
            size: file.size,
            type: file.mimetype,
            extension,
          },
        },
      });
    } catch (error) {
      if (transaction) {
        try {
          await transaction.rollback();
        } catch {}
      }

      if (uploadedPath) {
        await deleteFromNextcloud(uploadedPath);
      }

      console.error("Create supplier factor period error:", error);

      return res.status(500).json({
        success: false,
        message: "حدث خطأ أثناء إنشاء فترة معاملات المورد",
      });
    }
  }

  /* ------------------------------------------------------------------------ */
  /* Save Product Factors                                                     */
  /* ------------------------------------------------------------------------ */

  static async saveProductFactors(req, res) {
    let transaction = null;

    try {
      const periodId = Number(req.params.periodId);

      const products = req.body.products;

      if (!Number.isInteger(periodId) || periodId <= 0) {
        return res.status(400).json({
          success: false,
          message: "معرّف الفترة غير صحيح",
        });
      }

      if (!Array.isArray(products) || !products.length) {
        return res.status(400).json({
          success: false,
          message: "قائمة معاملات المنتجات غير صحيحة",
        });
      }

      const normalizedProducts = [];
      const seenProductIds = new Set();

      for (const product of products) {
        const productId = Number(product?.productId);

        const factor = normalizeFactor(product?.factor);

        const additionalAmount = normalizeAdditionalAmount(
          product?.additionalAmount,
        );

        const type = String(product?.type || "")
          .trim()
          .toUpperCase();

        /*
          لا نستخدم DESERT كقيمة افتراضية هنا.
          يجب أن تصل قيمة نوع البورصة صحيحة من الواجهة،
          وإلا نرجع رسالة خطأ بدل حفظ قيمة خاطئة.
        */
        const exchangeMarketType = getProductExchangeMarket(product);

        const calculationMethod = normalizeCalculationMethod(
          product?.calculationMethod,
        );

        if (
          !Number.isInteger(productId) ||
          productId <= 0 ||
          factor === null ||
          additionalAmount === null ||
          !["WHITE", "RED", "BALADI"].includes(type) ||
          !exchangeMarketType ||
          !isValidCalculationMethod(calculationMethod)
        ) {
          return res.status(400).json({
            success: false,
            message: `بيانات أحد معاملات المنتجات غير صحيحة. رقم المنتج: ${productId || "غير معروف"}`,
          });
        }

        if (seenProductIds.has(productId)) {
          return res.status(400).json({
            success: false,
            message: `المنتج رقم ${productId} مكرر في قائمة الحفظ`,
          });
        }

        seenProductIds.add(productId);

        normalizedProducts.push({
          productId,
          factor,
          additionalAmount,
          type,
          exchangeMarketType,
          calculationMethod,
        });
      }

      const pool = await retailPoolPromise;

      transaction = new sql.Transaction(pool);

      await transaction.begin();

      const periodRequest = new sql.Request(transaction).input(
        "periodId",
        sql.BigInt,
        periodId,
      );

      const periodResult = await periodRequest.query(`
        SELECT TOP (1)
          Id,
          SupplierId
        FROM dbo.SupplierFactors
        WHERE Id = @periodId;
      `);

      if (!periodResult.recordset.length) {
        await transaction.rollback();

        transaction = null;

        return res.status(404).json({
          success: false,
          message: "الفترة غير موجودة",
        });
      }

      const supplierId = periodResult.recordset[0].SupplierId;

      const savedProducts = [];

      for (const product of normalizedProducts) {
        const request = new sql.Request(transaction);

        request
          .input("periodId", sql.BigInt, periodId)
          .input("productId", sql.BigInt, product.productId)
          .input("supplierId", sql.Int, supplierId)
          .input("factor", sql.Decimal(18, 6), product.factor)
          .input(
            "additionalAmount",
            sql.Decimal(18, 4),
            product.additionalAmount,
          )
          .input("type", sql.VarChar(10), product.type)
          .input(
            "exchangeMarketType",
            sql.VarChar(20),
            product.exchangeMarketType,
          )
          .input(
            "calculationMethod",
            sql.VarChar(30),
            product.calculationMethod,
          );

        const link = await request.query(`
          SELECT TOP (1)
            cp.Id
          FROM dbo.CostProductSuppliers cps
          INNER JOIN dbo.CostProducts cp
            ON cp.Id = cps.ProductId
          WHERE
            cps.SupplierId = @supplierId
            AND cps.ProductId = @productId
            AND cps.IsActive = 1
            AND cp.IsActive = 1
            AND cp.ProductCategory = 'EGG';
        `);

        if (!link.recordset.length) {
          throw new Error(
            `Product ${product.productId} is not linked to supplier ${supplierId}`,
          );
        }

        await request.query(`
          IF EXISTS (
            SELECT 1
            FROM dbo.SupplierFactorProducts
            WHERE
              SupplierFactorId = @periodId
              AND ProductId = @productId
          )
          BEGIN
            UPDATE dbo.SupplierFactorProducts
            SET
              BaseFactor = @factor,
              BaseAdditionalAmount = @additionalAmount,
              ExchangeType = @type,
              ExchangeMarketType = @exchangeMarketType,
              CalculationMethod = @calculationMethod,
              UpdatedAt = SYSDATETIME()
            WHERE
              SupplierFactorId = @periodId
              AND ProductId = @productId;
          END
          ELSE
          BEGIN
            INSERT INTO dbo.SupplierFactorProducts (
              SupplierFactorId,
              ProductId,
              BaseFactor,
              BaseAdditionalAmount,
              HighestFactor,
              ExchangeType,
              ExchangeMarketType,
              CalculationMethod,
              CreatedAt
            )
            VALUES (
              @periodId,
              @productId,
              @factor,
              @additionalAmount,
              @factor,
              @type,
              @exchangeMarketType,
              @calculationMethod,
              SYSDATETIME()
            );
          END;
        `);

        await recalculateHighestFactor(
          new sql.Request(transaction),
          periodId,
          product.productId,
        );

        savedProducts.push({
          productId: product.productId,
          exchangeType: product.type,
          exchangeMarketType: product.exchangeMarketType,
        });
      }

      /*
        قراءة القيم بعد الحفظ داخل نفس Transaction
        للتأكد أن نوع البورصة الذي اختاره المستخدم
        تم تخزينه بالفعل.
      */
      const verificationRequest = new sql.Request(transaction).input(
        "periodId",
        sql.BigInt,
        periodId,
      );

      const verificationResult = await verificationRequest.query(`
        SELECT
          ProductId,
          ExchangeType,
          ExchangeMarketType
        FROM dbo.SupplierFactorProducts
        WHERE SupplierFactorId = @periodId;
      `);

      const savedMap = new Map(
        verificationResult.recordset.map((row) => [
          Number(row.ProductId),
          {
            exchangeType: String(row.ExchangeType || "").toUpperCase(),
            exchangeMarketType: normalizeExchangeMarketType(
              row.ExchangeMarketType,
            ),
          },
        ]),
      );

      for (const product of normalizedProducts) {
        const saved = savedMap.get(product.productId);

        if (
          !saved ||
          saved.exchangeType !== product.type ||
          saved.exchangeMarketType !== product.exchangeMarketType
        ) {
          throw new Error(
            `Exchange market type verification failed for product ${product.productId}`,
          );
        }
      }

      await transaction.commit();

      transaction = null;

      const recalculation = await runRecalculationAfterSave();

      return res.status(200).json({
        success: true,

        message: getSaveMessage("تم حفظ معاملات المنتجات بنجاح"),

        ...recalculation,

        savedProducts,
      });
    } catch (error) {
      if (transaction) {
        try {
          await transaction.rollback();
        } catch {}
      }

      console.error("Save supplier product factors error:", error);

      return res.status(500).json({
        success: false,
        message: "حدث خطأ أثناء حفظ معاملات المنتجات",
        error: error.message,
        sqlErrorNumber: error.number,
      });
    }
  }

  /* ------------------------------------------------------------------------ */
  /* Update Product Factor                                                    */
  /* ------------------------------------------------------------------------ */

  static async updateProductFactor(req, res) {
    try {
      const periodId = Number(req.params.periodId);

      const productId = Number(req.params.productId);

      const hasFactor = Object.prototype.hasOwnProperty.call(
        req.body,
        "factor",
      );

      const hasAdditionalAmount = Object.prototype.hasOwnProperty.call(
        req.body,
        "additionalAmount",
      );

      const hasCalculationMethod = Object.prototype.hasOwnProperty.call(
        req.body,
        "calculationMethod",
      );

      if (
        !Number.isInteger(periodId) ||
        periodId <= 0 ||
        !Number.isInteger(productId) ||
        productId <= 0 ||
        (!hasFactor && !hasAdditionalAmount && !hasCalculationMethod)
      ) {
        return res.status(400).json({
          success: false,
          message: "بيانات تعديل المنتج غير صحيحة",
        });
      }

      const factor = hasFactor ? normalizeFactor(req.body.factor) : undefined;

      const additionalAmount = hasAdditionalAmount
        ? normalizeAdditionalAmount(req.body.additionalAmount)
        : undefined;

      const calculationMethod = hasCalculationMethod
        ? req.body.calculationMethod
        : undefined;

      if (
        (hasFactor && factor === null) ||
        (hasAdditionalAmount && additionalAmount === null) ||
        (hasCalculationMethod && !isValidCalculationMethod(calculationMethod))
      ) {
        return res.status(400).json({
          success: false,
          message: "المعامل أو المبلغ الإضافي أو طريقة الحساب غير صحيحة",
        });
      }

      const pool = await retailPoolPromise;

      const request = pool
        .request()
        .input("periodId", sql.BigInt, periodId)
        .input("productId", sql.BigInt, productId);

      const sets = [];

      if (hasFactor) {
        request.input("factor", sql.Decimal(18, 6), factor);

        sets.push(`
          BaseFactor = @factor,
          HighestFactor = CASE
            WHEN ISNULL(branchFactors.MaxFactor, @factor) > @factor
              THEN branchFactors.MaxFactor
            ELSE @factor
          END
        `);
      }

      if (hasAdditionalAmount) {
        request.input("additionalAmount", sql.Decimal(18, 4), additionalAmount);

        sets.push("BaseAdditionalAmount = @additionalAmount");
      }

      if (hasCalculationMethod) {
        request.input("calculationMethod", sql.VarChar(30), calculationMethod);

        sets.push("CalculationMethod = @calculationMethod");
      }

      const result = await request.query(`
        UPDATE sfp
        SET
          ${sets.join(", ")},
          UpdatedAt = SYSDATETIME()
        FROM dbo.SupplierFactorProducts sfp
        OUTER APPLY (
          SELECT MAX(sfb.Factor) AS MaxFactor
          FROM dbo.SupplierFactorBranchOverrides sfb
          WHERE sfb.SupplierFactorProductId = sfp.Id
        ) branchFactors
        WHERE
          sfp.SupplierFactorId = @periodId
          AND sfp.ProductId = @productId;

        SELECT @@ROWCOUNT AS UpdatedCount;
      `);

      const updatedCount = result.recordsets?.[0]?.[0]?.UpdatedCount ?? 0;

      if (!updatedCount) {
        return res.status(404).json({
          success: false,
          message: "بيانات المنتج غير موجودة في هذه الفترة",
        });
      }

      const recalculation = await runRecalculationAfterSave();

      return res.status(200).json({
        success: true,

        message: getSaveMessage("تم تعديل بيانات المنتج بنجاح"),

        ...recalculation,
      });
    } catch (error) {
      console.error("Update supplier product factor error:", error);

      return res.status(500).json({
        success: false,
        message: "حدث خطأ أثناء تعديل بيانات المنتج",
        error: error.message,
        sqlErrorNumber: error.number,
      });
    }
  }

  /* ------------------------------------------------------------------------ */
  /* Save Branch Override                                                     */
  /* ------------------------------------------------------------------------ */

  static async saveBranchOverride(req, res) {
    try {
      const periodId = Number(req.params.periodId);

      const productId = Number(req.params.productId);

      const branchId = Number(req.params.branchId);

      const hasFactor = Object.prototype.hasOwnProperty.call(
        req.body,
        "factor",
      );

      const hasAdditionalAmount = Object.prototype.hasOwnProperty.call(
        req.body,
        "additionalAmount",
      );

      if (
        !Number.isInteger(periodId) ||
        periodId <= 0 ||
        !Number.isInteger(productId) ||
        productId <= 0 ||
        !Number.isInteger(branchId) ||
        branchId <= 0 ||
        (!hasFactor && !hasAdditionalAmount)
      ) {
        return res.status(400).json({
          success: false,
          message: "بيانات تعديل الفرع غير صحيحة",
        });
      }

      const requestedFactor = hasFactor
        ? normalizeFactor(req.body.factor)
        : undefined;

      const requestedAdditional = hasAdditionalAmount
        ? normalizeAdditionalAmount(req.body.additionalAmount)
        : undefined;

      if (
        (hasFactor && requestedFactor === null) ||
        (hasAdditionalAmount && requestedAdditional === null)
      ) {
        return res.status(400).json({
          success: false,
          message: "معامل الفرع أو المبلغ الإضافي غير صحيح",
        });
      }

      /* ------------------------- Validate Branch -------------------------- */

      const retailPool = await retailPoolPromise;

      const branchResult = await retailPool
        .request()
        .input("branchId", sql.Int, branchId).query(`
          SELECT TOP (1)
            branch
          FROM dbo.sys_branch
          WHERE
            branch = @branchId
            AND warehouse = 1;
        `);

      if (!branchResult.recordset.length) {
        return res.status(404).json({
          success: false,
          message: "الفرع غير موجود",
        });
      }

      /* ------------------------- Retail DB -------------------------------- */

      const pool = await retailPoolPromise;

      const productResult = await pool
        .request()
        .input("periodId", sql.BigInt, periodId)
        .input("productId", sql.BigInt, productId).query(`
          SELECT
            Id,
            BaseFactor,
            BaseAdditionalAmount
          FROM dbo.SupplierFactorProducts
          WHERE
            SupplierFactorId = @periodId
            AND ProductId = @productId;
        `);

      const factorProduct = productResult.recordset[0];

      if (!factorProduct) {
        return res.status(404).json({
          success: false,
          message: "يجب حفظ بيانات المنتج الأساسية أولاً",
        });
      }

      /* ------------------------- Current Override ------------------------- */

      const currentResult = await pool
        .request()
        .input("supplierFactorProductId", sql.BigInt, factorProduct.Id)
        .input("branchId", sql.Int, branchId).query(`
          SELECT TOP (1)
            Factor,
            AdditionalAmount
          FROM dbo.SupplierFactorBranchOverrides
          WHERE
            SupplierFactorProductId = @supplierFactorProductId
            AND BranchId = @branchId;
        `);

      const current = currentResult.recordset[0] || null;

      const finalFactor = hasFactor
        ? requestedFactor
        : Number(current?.Factor ?? factorProduct.BaseFactor);

      const finalAdditionalAmount = hasAdditionalAmount
        ? requestedAdditional
        : Number(
            current?.AdditionalAmount ??
              factorProduct.BaseAdditionalAmount ??
              0,
          );

      /* ------------------------- Default Check ---------------------------- */

      const isDefault =
        finalFactor === Number(factorProduct.BaseFactor) &&
        finalAdditionalAmount ===
          Number(factorProduct.BaseAdditionalAmount ?? 0);

      /* ------------------------- Save Override ---------------------------- */

      const saveRequest = pool
        .request()
        .input("supplierFactorProductId", sql.BigInt, factorProduct.Id)
        .input("branchId", sql.Int, branchId)
        .input("factor", sql.Decimal(18, 6), finalFactor)
        .input("additionalAmount", sql.Decimal(18, 4), finalAdditionalAmount);

      if (isDefault) {
        await saveRequest.query(`
          DELETE FROM dbo.SupplierFactorBranchOverrides
          WHERE
            SupplierFactorProductId = @supplierFactorProductId
            AND BranchId = @branchId;
        `);
      } else {
        await saveRequest.query(`
          IF EXISTS (
            SELECT 1
            FROM dbo.SupplierFactorBranchOverrides
            WHERE
              SupplierFactorProductId = @supplierFactorProductId
              AND BranchId = @branchId
          )
          BEGIN
            UPDATE dbo.SupplierFactorBranchOverrides
            SET
              Factor = @factor,
              AdditionalAmount = @additionalAmount,
              UpdatedAt = SYSDATETIME()
            WHERE
              SupplierFactorProductId = @supplierFactorProductId
              AND BranchId = @branchId;
          END
          ELSE
          BEGIN
            INSERT INTO dbo.SupplierFactorBranchOverrides (
              SupplierFactorProductId,
              BranchId,
              Factor,
              AdditionalAmount,
              CreatedAt
            )
            VALUES (
              @supplierFactorProductId,
              @branchId,
              @factor,
              @additionalAmount,
              SYSDATETIME()
            );
          END;
        `);
      }

      /* ------------------------- Recalculate Highest ---------------------- */

      await recalculateHighestFactor(pool.request(), periodId, productId);

      const recalculation = await runRecalculationAfterSave();

      return res.status(200).json({
        success: true,

        message: getSaveMessage("تم حفظ تعديلات الفرع بنجاح"),

        ...recalculation,

        values: {
          factor: finalFactor,
          additionalAmount: finalAdditionalAmount,
          isDefault,
        },
      });
    } catch (error) {
      console.error("Save branch factor override error:", error);

      return res.status(500).json({
        success: false,
        message: "حدث خطأ أثناء حفظ تعديلات الفرع",
        error: error.message,
        sqlErrorNumber: error.number,
      });
    }
  }

  /* ------------------------------------------------------------------------ */
  /* Reset Branch Override                                                    */
  /* ------------------------------------------------------------------------ */

  static async resetBranchOverride(req, res) {
    try {
      const periodId = Number(req.params.periodId);

      const productId = Number(req.params.productId);

      const branchId = Number(req.params.branchId);

      if (
        !Number.isInteger(periodId) ||
        periodId <= 0 ||
        !Number.isInteger(productId) ||
        productId <= 0 ||
        !Number.isInteger(branchId) ||
        branchId <= 0
      ) {
        return res.status(400).json({
          success: false,
          message: "بيانات الفرع أو المنتج غير صحيحة",
        });
      }

      const pool = await retailPoolPromise;

      await pool
        .request()
        .input("periodId", sql.BigInt, periodId)
        .input("productId", sql.BigInt, productId)
        .input("branchId", sql.Int, branchId).query(`
          DELETE sfb
          FROM dbo.SupplierFactorBranchOverrides sfb
          INNER JOIN dbo.SupplierFactorProducts sfp
            ON sfp.Id = sfb.SupplierFactorProductId
          WHERE
            sfp.SupplierFactorId = @periodId
            AND sfp.ProductId = @productId
            AND sfb.BranchId = @branchId;
        `);

      await recalculateHighestFactor(pool.request(), periodId, productId);

      const recalculation = await runRecalculationAfterSave();

      return res.status(200).json({
        success: true,

        message: getSaveMessage(
          "تمت إعادة معامل ومبلغ الفرع إلى القيم الأساسية",
        ),

        ...recalculation,
      });
    } catch (error) {
      console.error("Reset branch factor error:", error);

      return res.status(500).json({
        success: false,
        message: "حدث خطأ أثناء إعادة بيانات الفرع",
      });
    }
  }

  /* ------------------------------------------------------------------------ */
  /* Get Cost Register                                                        */
  /* ------------------------------------------------------------------------ */

  static async getCostRegister(req, res) {
    try {
      const date = String(req.query.date || "");

      const search = String(req.query.search || "").trim();

      if (!isValidDate(date)) {
        return res.status(400).json({
          success: false,
          message: "تاريخ البورصة غير صحيح",
        });
      }

      const pool = await retailPoolPromise;

      const request = pool
        .request()
        .input("date", sql.Date, date)
        .input("search", sql.NVarChar(250), `%${search}%`);

      const result = await request.query(`
        WITH MarketPrices AS (
          SELECT
            h.egg_type AS EggType,
            et.name AS ExchangeName,
            et.is_average AS IsAverage,
            h.price AS MarketPrice,
            h.exchange_date AS ExchangeDate,
            ROW_NUMBER() OVER (
              PARTITION BY
                h.egg_type,
                h.exchange_type_id
              ORDER BY
                h.saved_at DESC,
                h.id DESC
            ) AS rn
          FROM dbo.EggExchangePriceHistory h
          INNER JOIN dbo.EggExchangeTypes et
            ON et.id = h.exchange_type_id
          WHERE
            h.exchange_date = @date
        )

        SELECT
          sf.SupplierId,
          cp.Id AS ProductId,
          cp.Itemean,
          cp.Barcode,
          cp.ProductName,
          cp.BaseUnit,
          sfp.ExchangeType,
          sfp.ExchangeMarketType,
          mp.ExchangeDate,
          mp.MarketPrice,
          selected.PriceSource,
          selected.Factor AS HighestFactor,
          selected.AdditionalAmount AS HighestAdditionalAmount,
          selected.CostPrice,
          sfp.CalculationMethod

        FROM dbo.SupplierFactors sf

        INNER JOIN dbo.SupplierFactorProducts sfp
          ON sfp.SupplierFactorId = sf.Id

        INNER JOIN dbo.CostProducts cp
          ON cp.Id = sfp.ProductId

        INNER JOIN dbo.CostProductSuppliers cps
          ON cps.ProductId = cp.Id
          AND cps.SupplierId = sf.SupplierId
          AND cps.IsActive = 1

        INNER JOIN MarketPrices mp
          ON mp.rn = 1
          AND UPPER(LTRIM(RTRIM(mp.EggType))) =
              UPPER(LTRIM(RTRIM(sfp.ExchangeType)))
          AND (
            (
              UPPER(LTRIM(RTRIM(sfp.ExchangeMarketType))) = 'DESERT'
              AND ISNULL(mp.IsAverage, 0) = 0
              AND LTRIM(RTRIM(mp.ExchangeName)) = N'صحراوي'
            )
            OR
            (
              UPPER(LTRIM(RTRIM(sfp.ExchangeMarketType))) = 'AVERAGE'
              AND ISNULL(mp.IsAverage, 0) = 1
            )
            OR
            (
              UPPER(LTRIM(RTRIM(sfp.ExchangeMarketType))) = 'CITRO'
              AND ISNULL(mp.IsAverage, 0) = 0
              AND LTRIM(RTRIM(mp.ExchangeName)) = N'سيترو'
            )
          )

        CROSS APPLY (
          SELECT TOP (1)
            c.PriceSource,
            c.Factor,
            c.AdditionalAmount,

            CAST(
              CASE
                WHEN ISNULL(
                  sfp.CalculationMethod,
                  'AMOUNT_THEN_FACTOR'
                ) = 'FACTOR_THEN_AMOUNT'
                  THEN
                    mp.MarketPrice * c.Factor
                    + c.AdditionalAmount
                ELSE
                    (
                      mp.MarketPrice + c.AdditionalAmount
                    ) * c.Factor
              END
              AS DECIMAL(18, 4)
            ) AS CostPrice

          FROM (
            SELECT
              N'المعامل الأساسي' AS PriceSource,
              sfp.BaseFactor AS Factor,
              ISNULL(
                sfp.BaseAdditionalAmount,
                0
              ) AS AdditionalAmount

            UNION ALL

            SELECT
              CONCAT(N'فرع رقم ', sfb.BranchId),
              sfb.Factor,
              ISNULL(sfb.AdditionalAmount, 0)

            FROM dbo.SupplierFactorBranchOverrides sfb

            WHERE
              sfb.SupplierFactorProductId = sfp.Id
          ) c

          ORDER BY
            CASE
              WHEN ISNULL(
                sfp.CalculationMethod,
                'AMOUNT_THEN_FACTOR'
              ) = 'FACTOR_THEN_AMOUNT'
                THEN
                  mp.MarketPrice * c.Factor
                  + c.AdditionalAmount
              ELSE
                  (
                    mp.MarketPrice + c.AdditionalAmount
                  ) * c.Factor
            END DESC
        ) selected

        WHERE
          sf.StartDate <= @date
          AND (
            sf.EndDate IS NULL
            OR sf.EndDate >= @date
          )
          AND (
            @search = N'%%'
            OR CAST(sf.SupplierId AS NVARCHAR(30)) LIKE @search
            OR cp.ProductName LIKE @search
            OR cp.Itemean LIKE @search
            OR cp.Barcode LIKE @search
          )

        ORDER BY
          sf.SupplierId,
          cp.ProductName;
      `);

      /* ------------------------- Supplier Names --------------------------- */

      const retailPool = await retailPoolPromise;

      const suppliersResult = await retailPool.request().query(`
          SELECT
            supplierno AS id,
            LTRIM(RTRIM(a_name)) AS name
          FROM dbo.sys_supplier
          WHERE status = 1;
        `);

      const supplierNames = new Map(
        suppliersResult.recordset.map((item) => [
          normalizeId(item.id),
          item.name,
        ]),
      );

      /* ------------------------- Response Rows ---------------------------- */

      const rows = result.recordset.map((row) => ({
        supplierId: row.SupplierId,

        supplierName: supplierNames.get(normalizeId(row.SupplierId)) || "",

        productId: row.ProductId,

        itemean: normalizeId(row.Itemean),

        barcode: normalizeId(row.Barcode),

        productName: row.ProductName,

        unitName: row.BaseUnit,

        type: String(row.ExchangeType).toLowerCase(),

        exchangeMarketType:
          normalizeExchangeMarketType(row.ExchangeMarketType) || "DESERT",

        exchangeDate: row.ExchangeDate,

        marketPrice: Number(row.MarketPrice),

        priceSource: row.PriceSource,

        highestFactor: Number(row.HighestFactor),

        additionalAmount: Number(row.HighestAdditionalAmount ?? 0),

        calculationMethod: normalizeCalculationMethod(row.CalculationMethod),

        cost: Number(row.CostPrice),
      }));

      return res.status(200).json({
        success: true,
        date,
        count: rows.length,
        rows,
      });
    } catch (error) {
      console.error("Get supplier cost register error:", error);

      return res.status(500).json({
        success: false,
        message: "حدث خطأ أثناء جلب سجل التكلفة",
      });
    }
  }

  /* ------------------------------------------------------------------------ */
  /* Download Attachment                                                      */
  /* ------------------------------------------------------------------------ */

  static async downloadAttachment(req, res) {
    try {
      const periodId = Number(req.params.periodId);

      if (!Number.isInteger(periodId) || periodId <= 0) {
        return res.status(400).json({
          success: false,
          message: "معرّف الفترة غير صحيح",
        });
      }

      const pool = await retailPoolPromise;

      const result = await pool
        .request()
        .input("periodId", sql.BigInt, periodId).query(`
          SELECT TOP (1)
            OriginalName,
            MimeType,
            WebDavPath
          FROM dbo.SupplierFactorAttachments
          WHERE SupplierFactorId = @periodId;
        `);

      const attachment = result.recordset[0];

      if (!attachment) {
        return res.status(404).json({
          success: false,
          message: "مرفق الفترة غير موجود",
        });
      }

      const response = await fetch(getWebDavUrl(attachment.WebDavPath), {
        method: "GET",
        headers: getNextcloudHeaders(),
      });

      if (!response.ok) {
        return res.status(502).json({
          success: false,
          message: "تعذر تحميل المرفق من Nextcloud",
        });
      }

      const buffer = Buffer.from(await response.arrayBuffer());

      res.setHeader(
        "Content-Type",
        attachment.MimeType || "application/octet-stream",
      );

      res.setHeader(
        "Content-Disposition",
        `attachment; filename*=UTF-8''${encodeURIComponent(
          attachment.OriginalName,
        )}`,
      );

      res.setHeader("Content-Length", buffer.length);

      return res.status(200).send(buffer);
    } catch (error) {
      console.error("Download supplier factor attachment error:", error);

      return res.status(500).json({
        success: false,
        message: "حدث خطأ أثناء تحميل المرفق",
      });
    }
  }
}

export default EggSupplierFactorsController;
