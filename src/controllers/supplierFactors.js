import { retailPoolPromise, sql } from "../config/db.js";
import { nextcloudConfig } from "../config/nextcloud.js";
import { recalculateExchangeCosts } from "../services/costRecalculationService.js";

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

const getPreviousDate = (dateString) => {
  const date = new Date(`${dateString}T00:00:00.000Z`);
  date.setUTCDate(date.getUTCDate() - 1);
  return date.toISOString().slice(0, 10);
};

const isValidDate = (value) => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(value || ""))) return false;

  const date = new Date(`${value}T00:00:00.000Z`);

  return (
    !Number.isNaN(date.getTime()) &&
    date.toISOString().slice(0, 10) === value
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

const CALCULATION_METHODS = [
  "AMOUNT_THEN_FACTOR",
  "FACTOR_THEN_AMOUNT",
];

const normalizeCalculationMethod = (value) =>
  value === "FACTOR_THEN_AMOUNT"
    ? "FACTOR_THEN_AMOUNT"
    : "AMOUNT_THEN_FACTOR";

const isValidCalculationMethod = (value) =>
  CALCULATION_METHODS.includes(value);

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

  if (
    exchangePrice === null ||
    exchangePrice === undefined ||
    exchangePrice === "" ||
    !Number.isFinite(price) ||
    !Number.isFinite(amount) ||
    !Number.isFinite(multiplier) ||
    multiplier <= 0
  ) {
    return null;
  }

  const method = normalizeCalculationMethod(calculationMethod);

  const result =
    method === "FACTOR_THEN_AMOUNT"
      ? price * multiplier + amount
      : (price + amount) * multiplier;

  return Math.round((result + Number.EPSILON) * 10000) / 10000;
};

const formatDateOnly = (value) => {
  if (!value) return null;

  if (typeof value === "string" && /^\d{4}-\d{2}-\d{2}/.test(value)) {
    return value.slice(0, 10);
  }

  const date = new Date(value);

  return Number.isNaN(date.getTime())
    ? null
    : date.toISOString().slice(0, 10);
};

/* -------------------------------------------------------------------------- */
/* Cost Recalculation                                                         */
/* -------------------------------------------------------------------------- */

const recalculateLatestExchangeCosts = async () => {
  const pool = await retailPoolPromise;

  const result = await pool.request().query(`
    SELECT TOP (1)
      Id
    FROM dbo.DailyExchanges
    ORDER BY ExchangeDate DESC, Id DESC;
  `);

  const exchangeId = result.recordset[0]?.Id;

  if (!exchangeId) return null;

  return recalculateExchangeCosts(Number(exchangeId));
};

const runRecalculationAfterSave = async () => {
  try {
    return {
      recalculationFailed: false,
      recalculation: await recalculateLatestExchangeCosts(),
    };
  } catch (error) {
    console.error(
      "Supplier factors saved but cost recalculation failed:",
      error,
    );

    return {
      recalculationFailed: true,
      recalculationError:
        process.env.NODE_ENV !== "production" ? error.message : undefined,
    };
  }
};

const getSaveMessage = (normalMessage, recalculation) =>
  recalculation?.recalculationFailed
    ? `${normalMessage}، ولكن تعذرت إعادة حساب التكاليف.`
    : normalMessage;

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
    .map((part) => encodeURIComponent(part))
    .join("/");

  return encodedPath ? `${baseUrl}/${encodedPath}` : baseUrl;
};

const ensureNextcloudDirectories = async (relativeDirectory) => {
  const headers = getNextcloudHeaders();
  const parts = relativeDirectory.split("/").filter(Boolean);

  let currentPath = "";

  for (const part of parts) {
    currentPath = currentPath ? `${currentPath}/${part}` : part;

    const response = await fetch(getWebDavUrl(currentPath), {
      method: "MKCOL",
      headers,
    });

    if (![201, 405].includes(response.status)) {
      const responseText = await response.text().catch(() => "");

      throw new Error(
        `Nextcloud directory creation failed: ${response.status} ${response.statusText} ${responseText}`,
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
  const relativeDirectory = `${getSupplierFactorsRootFolder()}/${supplierId}`;
  const relativePath = `${relativeDirectory}/${fileName}`;

  await ensureNextcloudDirectories(relativeDirectory);

  const response = await fetch(getWebDavUrl(relativePath), {
    method: "PUT",
    headers: {
      ...getNextcloudHeaders(),
      "Content-Type": mimeType || "application/octet-stream",
    },
    body: buffer,
  });

  if (![200, 201, 204].includes(response.status)) {
    const responseText = await response.text().catch(() => "");

    throw new Error(
      `Nextcloud upload failed: ${response.status} ${response.statusText} ${responseText}`,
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
      const responseText = await response.text().catch(() => "");

      console.error(
        "Nextcloud delete failed:",
        response.status,
        response.statusText,
        responseText,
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
      COALESCE(latest.ExchangeType, cp.ExchangeType, 'WHITE') AS ExchangeType
    FROM dbo.CostProductSuppliers cps
    INNER JOIN dbo.CostProducts cp
      ON cp.Id = cps.ProductId
    OUTER APPLY (
      SELECT TOP (1)
        dep.ExchangeType
      FROM dbo.DailyExchangeProducts dep
      INNER JOIN dbo.DailyExchanges de
        ON de.Id = dep.ExchangeId
      WHERE dep.ProductId = cp.Id
      ORDER BY de.ExchangeDate DESC, dep.Id DESC
    ) latest
    WHERE cps.IsActive = 1
      AND cp.IsActive = 1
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

/**
 * HighestFactor مخزن للتوافق مع الاستخدامات الحالية فقط.
 * حساب التكلفة الفعلي يتم باستخدام معامل ومبلغ نفس الاختيار معًا.
 */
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
    WHERE sfp.SupplierFactorId = @periodId
      AND sfp.ProductId = @productId;
  `);
};

/* -------------------------------------------------------------------------- */
/* Controller                                                                 */
/* -------------------------------------------------------------------------- */

class SupplierFactorsController {
  /* ---------------------------------------------------------------------- */
  /* Get Branches                                                            */
  /* ---------------------------------------------------------------------- */


  static async getBranches(req, res) {
    try {
      const pool = await retailPoolPromise;

      const result = await pool.request().query(`
        SELECT
          b.branch AS id,
          LTRIM(RTRIM(b.a_name)) AS name,
          LTRIM(RTRIM(b.l_name)) AS englishName,
          b.govern AS governorateId,
          LTRIM(RTRIM(g.a_name)) AS governorateName,
          LTRIM(RTRIM(g.l_name)) AS governorateEnglishName
        FROM dbo.sys_branch b
        LEFT JOIN dbo.sys_govern g
          ON g.govern = b.govern
        WHERE b.warehouse = 1
        ORDER BY
          g.a_name,
          b.a_name;
      `);

      return res.status(200).json({
        success: true,
        count: result.recordset.length,
        branches: result.recordset,
      });
    } catch (error) {
      console.error("Supplier factors branches error:", error);

      return res.status(500).json({
        success: false,
        message: "حدث خطأ أثناء جلب الفروع",
      });
    }
  }

  /* ---------------------------------------------------------------------- */
  /* Get Suppliers                                                           */
  /* ---------------------------------------------------------------------- */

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
      console.error("Get supplier factors suppliers error:", error);

      return res.status(500).json({
        success: false,
        message: "حدث خطأ أثناء جلب الموردين والمنتجات",
      });
    }
  }

  /* ---------------------------------------------------------------------- */
  /* Get All Data                                                            */
  /* ---------------------------------------------------------------------- */

  static async getData(req, res) {
    try {
      const pool = await retailPoolPromise;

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

        pool.request().query(`
          SELECT TOP (1)
            ExchangeDate,
            WhitePrice,
            BaladiPrice
          FROM dbo.DailyExchanges
          ORDER BY ExchangeDate DESC, Id DESC;
        `),
      ]);

      const supplierMap = new Map();

      for (const supplier of retailSuppliers) {
        const supplierId = normalizeId(supplier.id);

        supplierMap.set(supplierId, {
          id: supplierId,
          name: supplier.name,
          products: [],
          periods: [],
        });
      }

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

        productMapBySupplier.set(
          `${supplierId}:${product.ProductId}`,
          item,
        );
      }

      const periodMap = new Map();

      for (const row of periodsResult.recordset) {
        const supplierId = normalizeId(row.SupplierId);
        const supplier = supplierMap.get(supplierId);

        if (!supplier) continue;

        const period = {
          id: row.Id,
          supplierId,

          startDate: formatDateOnly(row.StartDate),
          endDate: formatDateOnly(row.EndDate),

          notes: row.Notes || "",

          productFactors: {},
          productAdditionalAmounts: {},
          productCalculationMethods: {},
          productTypes: {},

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

        periodProductMap.set(String(row.SupplierFactorProductId), {
          period,
          product,
        });
      }

      for (const row of overridesResult.recordset) {
        const item = periodProductMap.get(
          String(row.SupplierFactorProductId),
        );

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

      const attachmentMap = new Map();

      for (const attachment of attachmentsResult.recordset) {
        attachmentMap.set(
          String(attachment.SupplierFactorId),
          attachment,
        );
      }

      for (const [periodId, period] of periodMap) {
        const attachment = attachmentMap.get(periodId);

        if (!attachment) continue;

        period.attachment = {
          originalName: attachment.OriginalName,
          fileName: attachment.StoredName,
          size: Number(attachment.FileSize),
          type: attachment.MimeType,
          extension: getFileExtension(attachment.OriginalName),
        };
      }

      const suppliers = Array.from(supplierMap.values())
        .filter((supplier) => supplier.products.length > 0)
        .sort((a, b) => a.name.localeCompare(b.name, "ar"));

      const exchange = exchangeResult.recordset[0] || null;

      const marketExchange = exchange
        ? {
            date: formatDateOnly(exchange.ExchangeDate),

            whitePrice:
              exchange.WhitePrice === null ||
              exchange.WhitePrice === undefined
                ? null
                : Number(exchange.WhitePrice),

            baladiPrice:
              exchange.BaladiPrice === null ||
              exchange.BaladiPrice === undefined
                ? null
                : Number(exchange.BaladiPrice),
          }
        : null;

      return res.status(200).json({
        success: true,
        suppliers,
        marketExchange,
      });
    } catch (error) {
      console.error("Get supplier factors data error:", error);

      return res.status(500).json({
        success: false,
        message: "حدث خطأ أثناء جلب بيانات معاملات الموردين",
      });
    }
  }

  /* ---------------------------------------------------------------------- */
  /* Create Period                                                           */
  /* ---------------------------------------------------------------------- */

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
              WHERE supplierno = @supplierId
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

      const storedName = `${sanitizeFileName(supplier.name)}_${startDate}.${extension}`;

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

      request.input("supplierId", sql.Int, supplierId);
      request.input("startDate", sql.Date, startDate);
      request.input("endDate", sql.Date, getPreviousDate(startDate));
      request.input("originalName", sql.NVarChar(255), file.originalname);
      request.input("storedName", sql.NVarChar(255), storedName);
      request.input("mimeType", sql.NVarChar(150), file.mimetype);
      request.input("fileSize", sql.BigInt, file.size);
      request.input("webDavPath", sql.NVarChar(1000), uploadedPath);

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
        startDate <= formatDateOnly(latestPeriod.StartDate)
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
        await request.input("previousPeriodId", sql.BigInt, latestPeriod.Id)
          .query(`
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

      /* نسخ معاملات المنتجات وطريقة الحساب وتعديلات الفروع */

      if (latestPeriod) {
        await request.input("newPeriodId", sql.BigInt, periodId).query(`
          INSERT INTO dbo.SupplierFactorProducts (
            SupplierFactorId,
            ProductId,
            BaseFactor,
            BaseAdditionalAmount,
            HighestFactor,
            ExchangeType,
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
            ISNULL(CalculationMethod, 'AMOUNT_THEN_FACTOR'),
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

      await request.input("attachmentPeriodId", sql.BigInt, periodId).query(`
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

        message: getSaveMessage(
          "تم إنشاء الفترة ورفع المرفق بنجاح",
          recalculation,
        ),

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

  /* ---------------------------------------------------------------------- */
  /* Save Product Factors                                                    */
  /* ---------------------------------------------------------------------- */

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

      for (const product of products) {
        const productId = Number(product.productId);
        const factor = normalizeFactor(product.factor);

        const additionalAmount = normalizeAdditionalAmount(
          product.additionalAmount,
        );

        const type = String(product.type || "").toUpperCase();

        const calculationMethod = normalizeCalculationMethod(
          product.calculationMethod,
        );

        if (
          !Number.isInteger(productId) ||
          productId <= 0 ||
          factor === null ||
          additionalAmount === null ||
          !["WHITE", "BALADI"].includes(type) ||
          !isValidCalculationMethod(calculationMethod)
        ) {
          return res.status(400).json({
            success: false,
            message: "بيانات أحد معاملات المنتجات غير صحيحة",
          });
        }

        normalizedProducts.push({
          productId,
          factor,
          additionalAmount,
          type,
          calculationMethod,
        });
      }

      const pool = await retailPoolPromise;

      transaction = new sql.Transaction(pool);

      await transaction.begin();

      const periodRequest = new sql.Request(transaction);

      periodRequest.input("periodId", sql.BigInt, periodId);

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

      for (const product of normalizedProducts) {
        const productRequest = new sql.Request(transaction);

        productRequest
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
            "calculationMethod",
            sql.VarChar(30),
            product.calculationMethod,
          );

        const linkResult = await productRequest.query(`
          SELECT TOP (1)
            cp.Id
          FROM dbo.CostProductSuppliers cps
          INNER JOIN dbo.CostProducts cp
            ON cp.Id = cps.ProductId
          WHERE cps.SupplierId = @supplierId
            AND cps.ProductId = @productId
            AND cps.IsActive = 1
            AND cp.IsActive = 1;
        `);

        if (!linkResult.recordset.length) {
          throw new Error(
            `Product ${product.productId} is not linked to supplier ${supplierId}`,
          );
        }

        await productRequest.query(`
          IF EXISTS (
            SELECT 1
            FROM dbo.SupplierFactorProducts
            WHERE SupplierFactorId = @periodId
              AND ProductId = @productId
          )
          BEGIN
            UPDATE dbo.SupplierFactorProducts
            SET
              BaseFactor = @factor,
              BaseAdditionalAmount = @additionalAmount,
              ExchangeType = @type,
              CalculationMethod = @calculationMethod,
              UpdatedAt = SYSDATETIME()
            WHERE SupplierFactorId = @periodId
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
      }

      await transaction.commit();
      transaction = null;

      const recalculation = await runRecalculationAfterSave();

      return res.status(200).json({
        success: true,

        message: getSaveMessage(
          "تم حفظ معاملات المنتجات بنجاح",
          recalculation,
        ),

        ...recalculation,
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
      });
    }
  }

  /* ---------------------------------------------------------------------- */
  /* Update Base Product Factor / Amount / Calculation Method                */
  /* ---------------------------------------------------------------------- */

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

      const factor = hasFactor
        ? normalizeFactor(req.body.factor)
        : undefined;

      const additionalAmount = hasAdditionalAmount
        ? normalizeAdditionalAmount(req.body.additionalAmount)
        : undefined;

      const calculationMethod = hasCalculationMethod
        ? req.body.calculationMethod
        : undefined;

      if (
        (hasFactor && factor === null) ||
        (hasAdditionalAmount && additionalAmount === null) ||
        (hasCalculationMethod &&
          !isValidCalculationMethod(calculationMethod))
      ) {
        return res.status(400).json({
          success: false,
          message: "المعامل أو المبلغ الإضافي أو طريقة الحساب غير صحيحة",
        });
      }

      const pool = await retailPoolPromise;
      const request = pool.request();

      request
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
        request.input(
          "additionalAmount",
          sql.Decimal(18, 4),
          additionalAmount,
        );

        sets.push("BaseAdditionalAmount = @additionalAmount");
      }

      if (hasCalculationMethod) {
        request.input(
          "calculationMethod",
          sql.VarChar(30),
          calculationMethod,
        );

        sets.push("CalculationMethod = @calculationMethod");
      }

      const result = await request.query(`
        UPDATE sfp
        SET
          ${sets.join(", ")},
          UpdatedAt = SYSDATETIME()
        FROM dbo.SupplierFactorProducts AS sfp
        OUTER APPLY (
          SELECT
            MAX(sfb.Factor) AS MaxFactor
          FROM dbo.SupplierFactorBranchOverrides AS sfb
          WHERE sfb.SupplierFactorProductId = sfp.Id
        ) AS branchFactors
        WHERE sfp.SupplierFactorId = @periodId
          AND sfp.ProductId = @productId;

        SELECT @@ROWCOUNT AS UpdatedCount;
      `);

      const updatedCount =
        result.recordsets?.[0]?.[0]?.UpdatedCount ?? 0;

      if (!updatedCount) {
        return res.status(404).json({
          success: false,
          message: "بيانات المنتج غير موجودة في هذه الفترة",
        });
      }

      const recalculation = await runRecalculationAfterSave();

      return res.status(200).json({
        success: true,

        message: getSaveMessage(
          "تم تعديل بيانات المنتج بنجاح",
          recalculation,
        ),

        ...recalculation,
      });
    } catch (error) {
      console.error("Update supplier product factor error:", {
        message: error.message,
        number: error.number,
        state: error.state,
        class: error.class,
        lineNumber: error.lineNumber,
        procedure: error.procName,
        periodId: req.params.periodId,
        productId: req.params.productId,
        body: {
          factor: req.body.factor,
          additionalAmount: req.body.additionalAmount,
          calculationMethod: req.body.calculationMethod,
        },
      });

      return res.status(500).json({
        success: false,
        message: "حدث خطأ أثناء تعديل بيانات المنتج",
        error: error.message,
        sqlErrorNumber: error.number,
      });
    }
  }

  /* ---------------------------------------------------------------------- */
  /* Save Branch Override: Factor + Additional Amount                       */
  /* ---------------------------------------------------------------------- */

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

      const pool = await retailPoolPromise;

      const branchResult = await pool
        .request()
        .input("branchId", sql.Int, branchId).query(`
          SELECT TOP (1)
            branch
          FROM dbo.sys_branch
          WHERE branch = @branchId
            AND warehouse = 1;
        `);

      if (!branchResult.recordset.length) {
        return res.status(404).json({
          success: false,
          message: "الفرع غير موجود",
        });
      }

      const productResult = await pool
        .request()
        .input("periodId", sql.BigInt, periodId)
        .input("productId", sql.BigInt, productId).query(`
          SELECT
            Id,
            BaseFactor,
            BaseAdditionalAmount
          FROM dbo.SupplierFactorProducts
          WHERE SupplierFactorId = @periodId
            AND ProductId = @productId;
        `);

      const factorProduct = productResult.recordset[0];

      if (!factorProduct) {
        return res.status(404).json({
          success: false,
          message: "يجب حفظ بيانات المنتج الأساسية أولاً",
        });
      }

      const currentResult = await pool
        .request()
        .input("supplierFactorProductId", sql.BigInt, factorProduct.Id)
        .input("branchId", sql.Int, branchId).query(`
          SELECT TOP (1)
            Factor,
            AdditionalAmount
          FROM dbo.SupplierFactorBranchOverrides
          WHERE SupplierFactorProductId = @supplierFactorProductId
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

      const baseFactor = Number(factorProduct.BaseFactor);

      const baseAdditionalAmount = Number(
        factorProduct.BaseAdditionalAmount ?? 0,
      );

      const isDefault =
        finalFactor === baseFactor &&
        finalAdditionalAmount === baseAdditionalAmount;

      const saveRequest = pool.request();

      saveRequest
        .input("supplierFactorProductId", sql.BigInt, factorProduct.Id)
        .input("branchId", sql.Int, branchId)
        .input("factor", sql.Decimal(18, 6), finalFactor)
        .input(
          "additionalAmount",
          sql.Decimal(18, 4),
          finalAdditionalAmount,
        );

      if (isDefault) {
        await saveRequest.query(`
          DELETE FROM dbo.SupplierFactorBranchOverrides
          WHERE SupplierFactorProductId = @supplierFactorProductId
            AND BranchId = @branchId;
        `);
      } else {
        await saveRequest.query(`
          IF EXISTS (
            SELECT 1
            FROM dbo.SupplierFactorBranchOverrides
            WHERE SupplierFactorProductId = @supplierFactorProductId
              AND BranchId = @branchId
          )
          BEGIN
            UPDATE dbo.SupplierFactorBranchOverrides
            SET
              Factor = @factor,
              AdditionalAmount = @additionalAmount,
              UpdatedAt = SYSDATETIME()
            WHERE SupplierFactorProductId = @supplierFactorProductId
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

      await recalculateHighestFactor(
        pool.request(),
        periodId,
        productId,
      );

      const recalculation = await runRecalculationAfterSave();

      return res.status(200).json({
        success: true,

        message: getSaveMessage(
          "تم حفظ تعديلات الفرع بنجاح",
          recalculation,
        ),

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
      });
    }
  }

  /* ---------------------------------------------------------------------- */
  /* Reset Branch Override                                                   */
  /* ---------------------------------------------------------------------- */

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
          WHERE sfp.SupplierFactorId = @periodId
            AND sfp.ProductId = @productId
            AND sfb.BranchId = @branchId;
        `);

      await recalculateHighestFactor(
        pool.request(),
        periodId,
        productId,
      );

      const recalculation = await runRecalculationAfterSave();

      return res.status(200).json({
        success: true,

        message: getSaveMessage(
          "تمت إعادة معامل ومبلغ الفرع إلى القيم الأساسية",
          recalculation,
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

  /* ---------------------------------------------------------------------- */
  /* Get Cost Register                                                       */
  /* ---------------------------------------------------------------------- */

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
      const request = pool.request();

      request
        .input("date", sql.Date, date)
        .input("search", sql.NVarChar(250), `%${search}%`);

      const result = await request.query(`
        SELECT
          sf.SupplierId,
          cp.Id AS ProductId,
          cp.Itemean,
          cp.Barcode,
          cp.ProductName,
          cp.BaseUnit,
          sfp.ExchangeType,
          de.ExchangeDate,

          CASE
            WHEN sfp.ExchangeType = 'BALADI'
              THEN de.BaladiPrice
            ELSE de.WhitePrice
          END AS MarketPrice,

          selected.PriceSource,
          selected.Factor AS HighestFactor,
          selected.AdditionalAmount AS HighestAdditionalAmount,
          selected.CostPrice,

          sfp.CalculationMethod

        FROM dbo.DailyExchanges de

        INNER JOIN dbo.SupplierFactors sf
          ON sf.StartDate <= de.ExchangeDate
         AND (
           sf.EndDate IS NULL
           OR sf.EndDate >= de.ExchangeDate
         )

        INNER JOIN dbo.SupplierFactorProducts sfp
          ON sfp.SupplierFactorId = sf.Id

        INNER JOIN dbo.CostProducts cp
          ON cp.Id = sfp.ProductId

        INNER JOIN dbo.CostProductSuppliers cps
          ON cps.ProductId = cp.Id
         AND cps.SupplierId = sf.SupplierId
         AND cps.IsActive = 1

        CROSS APPLY (
          SELECT
            CASE
              WHEN sfp.ExchangeType = 'BALADI'
                THEN de.BaladiPrice
              ELSE de.WhitePrice
            END AS ExchangePrice
        ) market

        CROSS APPLY (
          SELECT TOP (1)
            candidates.PriceSource,
            candidates.Factor,
            candidates.AdditionalAmount,

            CAST(
              CASE
                WHEN ISNULL(
                  sfp.CalculationMethod,
                  'AMOUNT_THEN_FACTOR'
                ) = 'FACTOR_THEN_AMOUNT'
                  THEN
                    market.ExchangePrice * candidates.Factor
                    + candidates.AdditionalAmount
                ELSE
                    (
                      market.ExchangePrice
                      + candidates.AdditionalAmount
                    ) * candidates.Factor
              END
              AS DECIMAL(18, 4)
            ) AS CostPrice

          FROM (
            SELECT
              N'سعر البورصة العام' AS PriceSource,
              sfp.BaseFactor AS Factor,
              ISNULL(sfp.BaseAdditionalAmount, 0) AS AdditionalAmount

            UNION ALL

            SELECT
              CONCAT(N'فرع رقم ', sfb.BranchId) AS PriceSource,
              sfb.Factor,
              ISNULL(sfb.AdditionalAmount, 0)
            FROM dbo.SupplierFactorBranchOverrides sfb
            WHERE sfb.SupplierFactorProductId = sfp.Id
          ) candidates

          ORDER BY
            CASE
              WHEN ISNULL(
                sfp.CalculationMethod,
                'AMOUNT_THEN_FACTOR'
              ) = 'FACTOR_THEN_AMOUNT'
                THEN
                  market.ExchangePrice * candidates.Factor
                  + candidates.AdditionalAmount
              ELSE
                  (
                    market.ExchangePrice
                    + candidates.AdditionalAmount
                  ) * candidates.Factor
            END DESC
        ) selected

        WHERE de.ExchangeDate = @date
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

      const suppliersResult = await pool.request().query(`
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

      const rows = result.recordset.map((row) => ({
        supplierId: row.SupplierId,

        supplierName:
          supplierNames.get(normalizeId(row.SupplierId)) || "",

        productId: row.ProductId,
        itemean: normalizeId(row.Itemean),
        barcode: normalizeId(row.Barcode),
        productName: row.ProductName,
        unitName: row.BaseUnit,

        type: String(row.ExchangeType).toLowerCase(),

        exchangeDate: row.ExchangeDate,
        marketPrice:
          row.MarketPrice === null || row.MarketPrice === undefined
            ? null
            : Number(row.MarketPrice),

        priceSource: row.PriceSource,

        highestFactor: Number(row.HighestFactor),

        additionalAmount: Number(
          row.HighestAdditionalAmount ?? 0,
        ),

        calculationMethod: normalizeCalculationMethod(
          row.CalculationMethod,
        ),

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

  /* ---------------------------------------------------------------------- */
  /* Download Period Attachment                                             */
  /* ---------------------------------------------------------------------- */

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

      const response = await fetch(
        getWebDavUrl(attachment.WebDavPath),
        {
          method: "GET",
          headers: getNextcloudHeaders(),
        },
      );

      if (!response.ok) {
        return res.status(502).json({
          success: false,
          message: "تعذر تحميل المرفق من Nextcloud",
        });
      }

      const buffer = Buffer.from(await response.arrayBuffer());
      const safeName = encodeURIComponent(attachment.OriginalName);

      res.setHeader(
        "Content-Type",
        attachment.MimeType || "application/octet-stream",
      );

      res.setHeader(
        "Content-Disposition",
        `attachment; filename*=UTF-8''${safeName}`,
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

export default SupplierFactorsController;