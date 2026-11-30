import {
  retailPoolPromise,
  sql,
} from "../config/db.js";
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
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(value || ""))) {
    return false;
  }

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

const ALLOWED_EXTENSIONS = [
  "jpg",
  "jpeg",
  "png",
  "webp",
  "pdf",
  "xls",
  "xlsx",
];

const MAX_ATTACHMENT_SIZE = 20 * 1024 * 1024;

/**
 * تحويل المبلغ الإضافي إلى رقم والتحقق من صحته.
 * القيمة الافتراضية صفر.
 */
const normalizeAdditionalAmount = (value) => {
  if (value === undefined || value === null || value === "") {
    return 0;
  }

  const amount = Number(value);

  if (!Number.isFinite(amount) || amount < 0) {
    return null;
  }

  return amount;
};

/* -------------------------------------------------------------------------- */
/* Cost Recalculation                                                         */
/* -------------------------------------------------------------------------- */

/**
 * إعادة حساب التكاليف اعتمادًا على أحدث بورصة.
 *
 * لا يتم استدعاء هذه الدالة داخل GET.
 * يجب استدعاؤها بعد نجاح حفظ أو تعديل بيانات معاملات الموردين.
 */
const recalculateLatestExchangeCosts = async () => {
  const pool = await retailPoolPromise;

  const result = await pool.request().query(`
    SELECT TOP (1)
      Id
    FROM dbo.DailyExchanges
    ORDER BY ExchangeDate DESC, Id DESC;
  `);

  const exchangeId = result.recordset[0]?.Id;

  if (!exchangeId) {
    return null;
  }

  return recalculateExchangeCosts(Number(exchangeId));
};

/**
 * تنفيذ إعادة الحساب بعد نجاح الحفظ.
 *
 * فشل إعادة الحساب لا يعني فشل عملية الحفظ الأساسية.
 */
const runRecalculationAfterSave = async () => {
  try {
    const result = await recalculateLatestExchangeCosts();

    return {
      recalculationFailed: false,
      recalculation: result,
    };
  } catch (error) {
    console.error(
      "Supplier factors saved but cost recalculation failed:",
      error,
    );

    return {
      recalculationFailed: true,
      recalculationError:
        process.env.NODE_ENV !== "production"
          ? error.message
          : undefined,
    };
  }
};

const getSaveMessage = (normalMessage, recalculation) => {
  if (recalculation?.recalculationFailed) {
    return `${normalMessage}، ولكن تعذرت إعادة حساب التكاليف.`;
  }

  return normalMessage;
};

/* -------------------------------------------------------------------------- */
/* Nextcloud                                                                  */
/* -------------------------------------------------------------------------- */

function getNextcloudHeaders() {
  return {
    Authorization: nextcloudConfig.authorization,
  };
}

// المسار الأساسي:
// MarketerID Backend/SupplierFactors
const getSupplierFactorsRootFolder = () => {
  return [
    nextcloudConfig.rootFolder,
    "SupplierFactors",
  ]
    .filter(Boolean)
    .join("/");
};

// تحويل مسار الملفات إلى WebDAV URL مع تشفير كل جزء بشكل منفصل
const getWebDavUrl = (relativePath = "") => {
  const baseUrl = nextcloudConfig.webDavUrl.replace(/\/+$/, "");

  const encodedPath = relativePath
    .split("/")
    .filter(Boolean)
    .map((part) => encodeURIComponent(part))
    .join("/");

  return encodedPath
    ? `${baseUrl}/${encodedPath}`
    : baseUrl;
};

// إنشاء المجلدات بالتتابع
const ensureNextcloudDirectories = async (relativeDirectory) => {
  const headers = getNextcloudHeaders();

  const parts = relativeDirectory
    .split("/")
    .filter(Boolean);

  let currentPath = "";

  for (const part of parts) {
    currentPath = currentPath
      ? `${currentPath}/${part}`
      : part;

    const response = await fetch(getWebDavUrl(currentPath), {
      method: "MKCOL",
      headers,
    });

    // 201 = تم إنشاء المجلد
    // 405 = المجلد موجود بالفعل
    if (![201, 405].includes(response.status)) {
      const responseText = await response.text().catch(() => "");

      throw new Error(
        `Nextcloud directory creation failed: ${response.status} ${response.statusText} ${responseText}`,
      );
    }
  }
};

// رفع المرفق
const uploadToNextcloud = async ({
  supplierId,
  fileName,
  buffer,
  mimeType,
}) => {
  const rootFolder = getSupplierFactorsRootFolder();

  const relativeDirectory = `${rootFolder}/${supplierId}`;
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

// حذف المرفق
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
      COALESCE(
        latest.ExchangeType,
        cp.ExchangeType,
        'WHITE'
      ) AS ExchangeType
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
    WHERE
      cps.IsActive = 1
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

const recalculateHighestFactor = async (
  request,
  periodId,
  productId,
) => {
  request.input("periodId", sql.BigInt, periodId);
  request.input("productId", sql.BigInt, productId);

  await request.query(`
    UPDATE sfp
    SET
      HighestFactor =
        CASE
          WHEN ISNULL(overrides.MaxFactor, sfp.BaseFactor)
               > sfp.BaseFactor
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

class SupplierFactorsController {
  /* ---------------------------------------------------------------------- */
  /* Get Branches                                                           */
  /* ---------------------------------------------------------------------- */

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
      console.error("Supplier factors branches error:", error);

      return res.status(500).json({
        success: false,
        message: "حدث خطأ أثناء جلب الفروع",
      });
    }
  }

  /* ---------------------------------------------------------------------- */
  /* Get Suppliers                                                          */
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
        const supplier = supplierMap.get(
          normalizeId(product.SupplierId),
        );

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
  /* Get All Supplier Factors Data                                          */
  /* ---------------------------------------------------------------------- */

  static async getData(req, res) {
    try {
      const managementPool = await retailPoolPromise;

      const [
        retailSuppliers,
        products,
        periodsResult,
        factorsResult,
        overridesResult,
        attachmentsResult,
      ] = await Promise.all([
        getActiveRetailSuppliers(),
        getSupplierProducts(),

        // Supplier periods
        managementPool.request().query(`
          SELECT
            Id,
            SupplierId,
            StartDate,
            EndDate,
            AdditionalAmount,
            Notes,
            CreatedAt,
            UpdatedAt
          FROM dbo.SupplierFactors
          ORDER BY SupplierId, StartDate DESC;
        `),

        // Product factors
        managementPool.request().query(`
          SELECT
            sfp.Id AS SupplierFactorProductId,
            sfp.SupplierFactorId,
            sfp.ProductId,
            sfp.BaseFactor,
            sfp.HighestFactor,
            sfp.ExchangeType,
            cp.Itemean,
            cp.Barcode,
            cp.ProductName,
            cp.BaseUnit
          FROM dbo.SupplierFactorProducts sfp
          INNER JOIN dbo.CostProducts cp
            ON cp.Id = sfp.ProductId;
        `),

        // Branch overrides
        managementPool.request().query(`
          SELECT
            sfb.SupplierFactorProductId,
            sfb.BranchId,
            sfb.Factor,
            sfp.SupplierFactorId,
            sfp.ProductId
          FROM dbo.SupplierFactorBranchOverrides sfb
          INNER JOIN dbo.SupplierFactorProducts sfp
            ON sfp.Id = sfb.SupplierFactorProductId;
        `),

        // Attachments
        managementPool.request().query(`
          SELECT
            SupplierFactorId,
            OriginalName,
            StoredName,
            MimeType,
            FileSize,
            WebDavPath
          FROM dbo.SupplierFactorAttachments;
        `),
      ]);

      // Build suppliers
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

      // Build supplier products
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

      // Build periods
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

          // المبلغ الإضافي الخاص بالمورد في هذه الفترة
          additionalAmount: Number(row.AdditionalAmount ?? 0),

          notes: row.Notes || "",
          productFactors: {},
          productTypes: {},
          overrides: {},
          productsSnapshot: supplier.products.map((product) => ({
            ...product,
          })),
          attachment: null,
        };

        supplier.periods.push(period);
        periodMap.set(String(row.Id), period);
      }

      // Build product factors
      const periodProductMap = new Map();

      for (const row of factorsResult.recordset) {
        const period = periodMap.get(
          String(row.SupplierFactorId),
        );

        if (!period) continue;

        const product = productMapBySupplier.get(
          `${period.supplierId}:${row.ProductId}`,
        );

        if (!product) continue;

        period.productFactors[product.key] = Number(row.BaseFactor);

        period.productTypes[product.key] = String(
          row.ExchangeType || "WHITE",
        ).toLowerCase();

        periodProductMap.set(
          String(row.SupplierFactorProductId),
          {
            period,
            product,
          },
        );
      }

      // Build branch overrides
      for (const row of overridesResult.recordset) {
        const item = periodProductMap.get(
          String(row.SupplierFactorProductId),
        );

        if (!item) continue;

        const { period, product } = item;

        if (!period.overrides[product.key]) {
          period.overrides[product.key] = {};
        }

        period.overrides[product.key][String(row.BranchId)] =
          Number(row.Factor);
      }

      // Build attachments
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

      // Response
      const suppliers = Array.from(supplierMap.values())
        .filter((supplier) => supplier.products.length > 0)
        .sort((a, b) => a.name.localeCompare(b.name, "ar"));

      return res.status(200).json({
        success: true,
        suppliers,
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
  /* Create Period + Upload Attachment                                      */
  /* ---------------------------------------------------------------------- */

  static async createPeriod(req, res) {
    let uploadedPath = null;
    let transaction = null;

    try {
      const supplierId = Number(req.body.supplierId);
      const startDate = String(req.body.startDate || "");
      const file = req.file;

      // المبلغ الإضافي للمورد في هذه الفترة.
      // إذا لم يتم إرساله تكون قيمته صفرًا.
      const additionalAmount = normalizeAdditionalAmount(
        req.body.additionalAmount,
      );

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

      if (additionalAmount === null) {
        return res.status(400).json({
          success: false,
          message: "المبلغ الإضافي غير صحيح. يجب أن يكون صفرًا أو رقمًا موجبًا",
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
          const retailPool = await retailPoolPromise;

          const result = await retailPool
            .request()
            .input("supplierId", sql.Int, supplierId)
            .query(`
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

      request.input("supplierId", sql.Int, supplierId);
      request.input("startDate", sql.Date, startDate);

      request.input(
        "additionalAmount",
        sql.Decimal(18, 4),
        additionalAmount,
      );

      request.input(
        "endDate",
        sql.Date,
        getPreviousDate(startDate),
      );

      request.input(
        "originalName",
        sql.NVarChar(255),
        file.originalname,
      );

      request.input(
        "storedName",
        sql.NVarChar(255),
        storedName,
      );

      request.input(
        "mimeType",
        sql.NVarChar(150),
        file.mimetype,
      );

      request.input("fileSize", sql.BigInt, file.size);

      request.input(
        "webDavPath",
        sql.NVarChar(1000),
        uploadedPath,
      );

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
        startDate <=
          new Date(latestPeriod.StartDate)
            .toISOString()
            .slice(0, 10)
      ) {
        await transaction.rollback();
        transaction = null;

        await deleteFromNextcloud(uploadedPath);
        uploadedPath = null;

        return res.status(400).json({
          success: false,
          message:
            "تاريخ بداية الفترة الجديدة يجب أن يكون بعد بداية آخر فترة",
        });
      }

      if (latestPeriod) {
        await request
          .input(
            "previousPeriodId",
            sql.BigInt,
            latestPeriod.Id,
          )
          .query(`
            UPDATE dbo.SupplierFactors
            SET
              EndDate = @endDate,
              UpdatedAt = SYSDATETIME()
            WHERE Id = @previousPeriodId;
          `);
      }

      // إنشاء الفترة مع حفظ المبلغ الإضافي.
      const insertResult = await request.query(`
        INSERT INTO dbo.SupplierFactors (
          SupplierId,
          StartDate,
          EndDate,
          AdditionalAmount,
          CreatedAt
        )
        OUTPUT INSERTED.Id
        VALUES (
          @supplierId,
          @startDate,
          NULL,
          @additionalAmount,
          SYSDATETIME()
        );
      `);

      const periodId = insertResult.recordset[0].Id;

      // نسخ معاملات المنتجات من الفترة السابقة.
      // المبلغ الإضافي لا يتم نسخه؛ بل يُحفظ بالقيمة التي أدخلها المستخدم للفترة الجديدة.
      if (latestPeriod) {
        await request
          .input("newPeriodId", sql.BigInt, periodId)
          .query(`
            INSERT INTO dbo.SupplierFactorProducts (
              SupplierFactorId,
              ProductId,
              BaseFactor,
              HighestFactor,
              ExchangeType,
              CreatedAt
            )
            SELECT
              @newPeriodId,
              ProductId,
              BaseFactor,
              BaseFactor,
              ExchangeType,
              SYSDATETIME()
            FROM dbo.SupplierFactorProducts
            WHERE SupplierFactorId = @previousPeriodId;
          `);
      }

      // حفظ المرفق
      await request
        .input("attachmentPeriodId", sql.BigInt, periodId)
        .query(`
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

      // مهم: الفترة والمرفق أصبحا محفوظين بالفعل.
      // لا تحذف المرفق إذا فشلت إعادة الحساب بعد ذلك.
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
          additionalAmount,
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

      // لا نحذف إلا الملف الذي لم يتم ربطه بسجل محفوظ في قاعدة البيانات.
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
  /* Save Product Factors                                                   */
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

      for (const product of products) {
        const productId = Number(product.productId);
        const factor = Number(product.factor);
        const type = String(product.type || "").toUpperCase();

        if (
          !Number.isInteger(productId) ||
          productId <= 0 ||
          !Number.isFinite(factor) ||
          factor <= 0 ||
          !["WHITE", "BALADI"].includes(type)
        ) {
          return res.status(400).json({
            success: false,
            message: "بيانات أحد معاملات المنتجات غير صحيحة",
          });
        }
      }

      const pool = await retailPoolPromise;

      transaction = new sql.Transaction(pool);
      await transaction.begin();

      const request = new sql.Request(transaction);
      request.input("periodId", sql.BigInt, periodId);

      const periodResult = await request.query(`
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

      for (const product of products) {
        const productId = Number(product.productId);
        const factor = Number(product.factor);
        const type = String(product.type).toUpperCase();

        const productRequest = new sql.Request(transaction);

        productRequest
          .input("periodId", sql.BigInt, periodId)
          .input("productId", sql.BigInt, productId)
          .input("supplierId", sql.Int, supplierId)
          .input("factor", sql.Decimal(18, 6), factor)
          .input("type", sql.VarChar(10), type);

        const linkResult = await productRequest.query(`
          SELECT TOP (1)
            cp.Id
          FROM dbo.CostProductSuppliers cps
          INNER JOIN dbo.CostProducts cp
            ON cp.Id = cps.ProductId
          WHERE
            cps.SupplierId = @supplierId
            AND cps.ProductId = @productId
            AND cps.IsActive = 1
            AND cp.IsActive = 1;
        `);

        if (!linkResult.recordset.length) {
          throw new Error(
            `Product ${productId} is not linked to supplier ${supplierId}`,
          );
        }

        await productRequest.query(`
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
              ExchangeType = @type,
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
              HighestFactor,
              ExchangeType,
              CreatedAt
            )
            VALUES (
              @periodId,
              @productId,
              @factor,
              @factor,
              @type,
              SYSDATETIME()
            );
          END;
        `);

        await recalculateHighestFactor(
          new sql.Request(transaction),
          periodId,
          productId,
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

      console.error(
        "Save supplier product factors error:",
        error,
      );

      return res.status(500).json({
        success: false,
        message: "حدث خطأ أثناء حفظ معاملات المنتجات",
      });
    }
  }

  /* ---------------------------------------------------------------------- */
  /* Update Base Product Factor                                             */
  /* ---------------------------------------------------------------------- */

  static async updateProductFactor(req, res) {
    try {
      const periodId = Number(req.params.periodId);
      const productId = Number(req.params.productId);
      const factor = Number(req.body.factor);

      if (
        !Number.isInteger(periodId) ||
        periodId <= 0 ||
        !Number.isInteger(productId) ||
        productId <= 0 ||
        !Number.isFinite(factor) ||
        factor <= 0
      ) {
        return res.status(400).json({
          success: false,
          message: "بيانات المعامل غير صحيحة",
        });
      }

      const pool = await retailPoolPromise;
      const request = pool.request();

      request
        .input("periodId", sql.BigInt, periodId)
        .input("productId", sql.BigInt, productId)
        .input("factor", sql.Decimal(18, 6), factor);

      const result = await request.query(`
        UPDATE dbo.SupplierFactorProducts
        SET
          BaseFactor = @factor,
          UpdatedAt = SYSDATETIME()
        WHERE
          SupplierFactorId = @periodId
          AND ProductId = @productId;

        SELECT @@ROWCOUNT AS UpdatedCount;
      `);

      const updatedCount =
        result.recordsets?.[0]?.[0]?.UpdatedCount ?? 0;

      if (!updatedCount) {
        return res.status(404).json({
          success: false,
          message: "معامل المنتج غير موجود في هذه الفترة",
        });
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
          "تم تعديل معامل المنتج بنجاح",
          recalculation,
        ),
        ...recalculation,
      });
    } catch (error) {
      console.error(
        "Update supplier product factor error:",
        error,
      );

      return res.status(500).json({
        success: false,
        message: "حدث خطأ أثناء تعديل معامل المنتج",
      });
    }
  }

  /* ---------------------------------------------------------------------- */
  /* Save Branch Override                                                   */
  /* ---------------------------------------------------------------------- */

  static async saveBranchOverride(req, res) {
    try {
      const periodId = Number(req.params.periodId);
      const productId = Number(req.params.productId);
      const branchId = Number(req.params.branchId);
      const factor = Number(req.body.factor);

      if (
        !Number.isInteger(periodId) ||
        periodId <= 0 ||
        !Number.isInteger(productId) ||
        productId <= 0 ||
        !Number.isInteger(branchId) ||
        branchId <= 0 ||
        !Number.isFinite(factor) ||
        factor <= 0
      ) {
        return res.status(400).json({
          success: false,
          message: "بيانات معامل الفرع غير صحيحة",
        });
      }

      const retailPool = await retailPoolPromise;

      const branchResult = await retailPool
        .request()
        .input("branchId", sql.Int, branchId)
        .query(`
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

      const pool = await retailPoolPromise;
      const request = pool.request();

      request
        .input("periodId", sql.BigInt, periodId)
        .input("productId", sql.BigInt, productId)
        .input("branchId", sql.Int, branchId)
        .input("factor", sql.Decimal(18, 6), factor);

      const productResult = await request.query(`
        SELECT
          Id,
          BaseFactor
        FROM dbo.SupplierFactorProducts
        WHERE
          SupplierFactorId = @periodId
          AND ProductId = @productId;
      `);

      const factorProduct = productResult.recordset[0];

      if (!factorProduct) {
        return res.status(404).json({
          success: false,
          message: "يجب حفظ معامل المنتج الأساسي أولاً",
        });
      }

      const overrideRequest = pool.request();

      overrideRequest
        .input(
          "supplierFactorProductId",
          sql.BigInt,
          factorProduct.Id,
        )
        .input("branchId", sql.Int, branchId)
        .input("factor", sql.Decimal(18, 6), factor);

      if (Number(factorProduct.BaseFactor) === factor) {
        await overrideRequest.query(`
          DELETE FROM dbo.SupplierFactorBranchOverrides
          WHERE
            SupplierFactorProductId = @supplierFactorProductId
            AND BranchId = @branchId;
        `);
      } else {
        await overrideRequest.query(`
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
              CreatedAt
            )
            VALUES (
              @supplierFactorProductId,
              @branchId,
              @factor,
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
          "تم حفظ معامل الفرع بنجاح",
          recalculation,
        ),
        ...recalculation,
      });
    } catch (error) {
      console.error(
        "Save branch factor override error:",
        error,
      );

      return res.status(500).json({
        success: false,
        message: "حدث خطأ أثناء حفظ معامل الفرع",
      });
    }
  }

  /* ---------------------------------------------------------------------- */
  /* Reset Branch Override                                                  */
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
      const request = pool.request();

      request
        .input("periodId", sql.BigInt, periodId)
        .input("productId", sql.BigInt, productId)
        .input("branchId", sql.Int, branchId);

      await request.query(`
        DELETE sfb
        FROM dbo.SupplierFactorBranchOverrides sfb
        INNER JOIN dbo.SupplierFactorProducts sfp
          ON sfp.Id = sfb.SupplierFactorProductId
        WHERE
          sfp.SupplierFactorId = @periodId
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
          "تمت إعادة معامل الفرع إلى المعامل الافتراضي",
          recalculation,
        ),
        ...recalculation,
      });
    } catch (error) {
      console.error("Reset branch factor error:", error);

      return res.status(500).json({
        success: false,
        message: "حدث خطأ أثناء إعادة معامل الفرع",
      });
    }
  }

  /* ---------------------------------------------------------------------- */
  /* Get Cost Register                                                      */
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
        .input(
          "search",
          sql.NVarChar(250),
          `%${search}%`,
        );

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

          N'سعر البورصة العام' AS PriceSource,

          factors.HighestFactor,

          -- المبلغ الإضافي الخاص بالمورد والفترة
          ISNULL(sf.AdditionalAmount, 0) AS AdditionalAmount,

          -- (سعر البورصة + المبلغ الإضافي) × أعلى معامل
          CAST(
            (
              (
                CASE
                  WHEN sfp.ExchangeType = 'BALADI'
                    THEN de.BaladiPrice
                  ELSE de.WhitePrice
                END
              ) + ISNULL(sf.AdditionalAmount, 0)
            ) * factors.HighestFactor
            AS DECIMAL(18, 4)
          ) AS CostPrice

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

        OUTER APPLY (
          SELECT MAX(sfb.Factor) AS MaxBranchFactor
          FROM dbo.SupplierFactorBranchOverrides sfb
          WHERE sfb.SupplierFactorProductId = sfp.Id
        ) branchFactors

        CROSS APPLY (
          SELECT
            CASE
              WHEN ISNULL(
                branchFactors.MaxBranchFactor,
                sfp.BaseFactor
              ) > sfp.BaseFactor
              THEN branchFactors.MaxBranchFactor
              ELSE sfp.BaseFactor
            END AS HighestFactor
        ) factors

        WHERE
          de.ExchangeDate = @date
          AND (
            @search = N'%%'
            OR CAST(sf.SupplierId AS NVARCHAR(30)) LIKE @search
            OR cp.ProductName LIKE @search
            OR cp.Itemean LIKE @search
            OR cp.Barcode LIKE @search
          )

        ORDER BY sf.SupplierId, cp.ProductName;
      `);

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

        marketPrice: Number(row.MarketPrice),

        priceSource: row.PriceSource,

        highestFactor: Number(row.HighestFactor),

        // المبلغ الإضافي بالجنيه
        additionalAmount: Number(row.AdditionalAmount ?? 0),

        cost: Number(row.CostPrice),
      }));

      return res.status(200).json({
        success: true,
        date,
        count: rows.length,
        rows,
      });
    } catch (error) {
      console.error(
        "Get supplier cost register error:",
        error,
      );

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
        .input("periodId", sql.BigInt, periodId)
        .query(`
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

      const buffer = Buffer.from(
        await response.arrayBuffer(),
      );

      const safeName = encodeURIComponent(
        attachment.OriginalName,
      );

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
      console.error(
        "Download supplier factor attachment error:",
        error,
      );

      return res.status(500).json({
        success: false,
        message: "حدث خطأ أثناء تحميل المرفق",
      });
    }
  }
}

export default SupplierFactorsController;