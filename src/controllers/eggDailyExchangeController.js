
import { randomUUID } from "node:crypto";
import {
  retailPoolPromise,
  sql,
} from "../config/db.js";

const EGG_TYPES = {
  white: "بيض أبيض",
  red: "بيض أحمر",
  baladi: "بيض بلدي",
};

const normalizeName = (value) =>
  String(value || "")
    .trim()
    .replace(/\s+/g, " ");

const isAverageName = (name) => normalizeName(name) === "متوسط";

const sendError = (res, error, message = "حدث خطأ أثناء تنفيذ العملية.") => {
  console.error("[EggDailyExchange]", error);

  return res.status(500).json({
    success: false,
    message,
    error: process.env.NODE_ENV === "development" ? error.message : undefined,
  });
};

const validateEggType = (type) => Object.hasOwn(EGG_TYPES, type);

class EggDailyExchangeController {
  /* ---------------------------------------------------------------------- */
  /* EXCHANGE TYPES                                                         */
  /* ---------------------------------------------------------------------- */

  static async getExchanges(req, res) {
    try {
      const pool = await retailPoolPromise;

      const result = await pool.request().query(`
        SELECT
          id,
          name,
          is_average AS isAverage,
          is_active AS isActive,
          created_at AS createdAt,
          updated_at AS updatedAt
        FROM dbo.EggExchangeTypes
        WHERE is_active = 1
        ORDER BY is_average, name;
      `);

      return res.json({
        success: true,
        exchanges: result.recordset,
      });
    } catch (error) {
      return sendError(res, error, "تعذر تحميل البورصات.");
    }
  }

  static async addExchange(req, res) {
    try {
      const name = normalizeName(req.body?.name);

      if (!name) {
        return res.status(400).json({
          success: false,
          message: "اكتب اسم البورصة.",
        });
      }

      const pool = await retailPoolPromise;
      const isAverage = isAverageName(name);

      const result = await pool
        .request()
        .input("name", sql.NVarChar(100), name)
        .input("isAverage", sql.Bit, isAverage).query(`
          INSERT INTO dbo.EggExchangeTypes
            (name, is_average, is_active, created_at)
          OUTPUT
            INSERTED.id,
            INSERTED.name,
            INSERTED.is_average AS isAverage,
            INSERTED.is_active AS isActive,
            INSERTED.created_at AS createdAt
          VALUES
            (@name, @isAverage, 1, SYSDATETIME());
        `);

      return res.status(201).json({
        success: true,
        message: "تمت إضافة البورصة بنجاح.",
        exchange: result.recordset[0],
      });
    } catch (error) {
      if (error.number === 2627 || error.number === 2601) {
        return res.status(409).json({
          success: false,
          message: "اسم البورصة موجود بالفعل، أو توجد بورصة متوسط مسجلة.",
        });
      }

      return sendError(res, error, "تعذر إضافة البورصة.");
    }
  }

  static async updateExchange(req, res) {
    try {
      const id = Number(req.params.id);
      const name = normalizeName(req.body?.name);

      if (!Number.isInteger(id) || id <= 0 || !name) {
        return res.status(400).json({
          success: false,
          message: "بيانات البورصة غير صحيحة.",
        });
      }

      const pool = await retailPoolPromise;

      const result = await pool
        .request()
        .input("id", sql.Int, id)
        .input("name", sql.NVarChar(100), name)
        .input("isAverage", sql.Bit, isAverageName(name)).query(`
          UPDATE dbo.EggExchangeTypes
          SET
            name = @name,
            is_average = @isAverage,
            updated_at = SYSDATETIME()
          OUTPUT
            INSERTED.id,
            INSERTED.name,
            INSERTED.is_average AS isAverage,
            INSERTED.is_active AS isActive,
            INSERTED.updated_at AS updatedAt
          WHERE id = @id
            AND is_active = 1;
        `);

      if (!result.recordset.length) {
        return res.status(404).json({
          success: false,
          message: "البورصة غير موجودة.",
        });
      }

      return res.json({
        success: true,
        message: "تم تعديل اسم البورصة.",
        exchange: result.recordset[0],
      });
    } catch (error) {
      if (error.number === 2627 || error.number === 2601) {
        return res.status(409).json({
          success: false,
          message: "اسم البورصة مستخدم بالفعل، أو توجد بورصة متوسط أخرى.",
        });
      }

      return sendError(res, error, "تعذر تعديل البورصة.");
    }
  }

  static async deleteExchange(req, res) {
    try {
      const id = Number(req.params.id);

      if (!Number.isInteger(id) || id <= 0) {
        return res.status(400).json({
          success: false,
          message: "رقم البورصة غير صحيح.",
        });
      }

      const pool = await retailPoolPromise;

      const assignmentResult = await pool.request().input("id", sql.Int, id)
        .query(`
          SELECT TOP 1 id
          FROM dbo.EggExchangeAssignments
          WHERE exchange_type_id = @id;
        `);

      if (assignmentResult.recordset.length) {
        return res.status(409).json({
          success: false,
          message: "لا يمكن حذف البورصة لأنها مستخدمة في تخصيص أنواع البيض.",
        });
      }

      const historyResult = await pool.request().input("id", sql.Int, id)
        .query(`
          SELECT TOP 1 id
          FROM dbo.EggExchangePriceHistory
          WHERE exchange_type_id = @id;
        `);

      if (historyResult.recordset.length) {
        return res.status(409).json({
          success: false,
          message: "لا يمكن حذف البورصة لوجود أسعار تاريخية مرتبطة بها.",
        });
      }

      const result = await pool.request().input("id", sql.Int, id).query(`
        DELETE FROM dbo.EggExchangeTypes
        WHERE id = @id
          AND is_active = 1;
      `);

      if (!result.rowsAffected[0]) {
        return res.status(404).json({
          success: false,
          message: "البورصة غير موجودة.",
        });
      }

      return res.json({
        success: true,
        message: "تم حذف البورصة.",
      });
    } catch (error) {
      return sendError(res, error, "تعذر حذف البورصة.");
    }
  }

  /* ---------------------------------------------------------------------- */
  /* ASSIGNMENTS                                                            */
  /* ---------------------------------------------------------------------- */

  static async getAssignments(req, res) {
    try {
      const pool = await retailPoolPromise;

      const result = await pool.request().query(`
        SELECT
          exchange_type_id AS exchangeId,
          egg_type AS eggType
        FROM dbo.EggExchangeAssignments
        ORDER BY egg_type, exchange_type_id;
      `);

      const assignments = {
        white: [],
        red: [],
        baladi: [],
      };

      for (const row of result.recordset) {
        if (assignments[row.eggType]) {
          assignments[row.eggType].push(row.exchangeId);
        }
      }

      return res.json({
        success: true,
        assignments,
      });
    } catch (error) {
      return sendError(res, error, "تعذر تحميل تخصيصات البورصات.");
    }
  }

  static async saveAssignments(req, res) {
    const assignments = req.body?.assignments;

    if (!assignments || typeof assignments !== "object") {
      return res.status(400).json({
        success: false,
        message: "بيانات التخصيصات غير صحيحة.",
      });
    }

    for (const type of Object.keys(EGG_TYPES)) {
      if (!Array.isArray(assignments[type])) {
        return res.status(400).json({
          success: false,
          message: `قائمة تخصيص ${EGG_TYPES[type]} غير صحيحة.`,
        });
      }
    }

    const pool = await retailPoolPromise;
    const transaction = new sql.Transaction(pool);

    try {
      await transaction.begin();

      const allIds = [
        ...new Set(Object.values(assignments).flat().map(Number)),
      ];

      if (allIds.some((id) => !Number.isInteger(id) || id <= 0)) {
        throw new Error("يوجد رقم بورصة غير صحيح داخل التخصيصات.");
      }

      if (allIds.length) {
        const request = new sql.Request(transaction);

        allIds.forEach((id, index) => {
          request.input(`id${index}`, sql.Int, id);
        });

        const params = allIds.map((_, index) => `@id${index}`).join(",");

        const validExchanges = await request.query(`
          SELECT id
          FROM dbo.EggExchangeTypes
          WHERE is_active = 1
            AND id IN (${params});
        `);

        if (validExchanges.recordset.length !== allIds.length) {
          throw new Error("بعض البورصات المحددة غير موجودة أو غير نشطة.");
        }
      }

      await new sql.Request(transaction).query(`
        DELETE FROM dbo.EggExchangeAssignments;
      `);

      for (const type of Object.keys(EGG_TYPES)) {
        const uniqueIds = [...new Set(assignments[type].map(Number))];

        for (const exchangeId of uniqueIds) {
          await new sql.Request(transaction)
            .input("exchangeId", sql.Int, exchangeId)
            .input("eggType", sql.NVarChar(20), type).query(`
              INSERT INTO dbo.EggExchangeAssignments
                (exchange_type_id, egg_type, created_at)
              VALUES
                (@exchangeId, @eggType, SYSDATETIME());
            `);
        }
      }

      await transaction.commit();

      return res.json({
        success: true,
        message: "تم حفظ تخصيصات البورصات.",
        assignments,
      });
    } catch (error) {
      try {
        await transaction.rollback();
      } catch {}

      return sendError(res, error, error.message || "تعذر حفظ التخصيصات.");
    }
  }

  /* ---------------------------------------------------------------------- */
  /* LOAD SAVED PRICES FOR A DATE                                           */
  /* ---------------------------------------------------------------------- */

  static async getPrices(req, res) {
    try {
      const exchangeDate = req.query.date;

      if (!exchangeDate) {
        return res.status(400).json({
          success: false,
          message: "تاريخ البورصة مطلوب.",
        });
      }

      const pool = await retailPoolPromise;

      const result = await pool
        .request()
        .input("exchangeDate", sql.Date, exchangeDate).query(`
          WITH RankedPrices AS
          (
            SELECT
              id,
              exchange_type_id AS exchangeId,
              egg_type AS eggType,
              price,
              is_average AS isAverage,
              save_batch_id AS saveBatchId,
              saved_at AS savedAt,
              ROW_NUMBER() OVER
              (
                PARTITION BY exchange_type_id, egg_type
                ORDER BY saved_at DESC, id DESC
              ) AS rowNumber
            FROM dbo.EggExchangePriceHistory
            WHERE exchange_date = @exchangeDate
          )
          SELECT
            exchangeId,
            eggType,
            price,
            isAverage,
            saveBatchId,
            savedAt
          FROM RankedPrices
          WHERE rowNumber = 1;
        `);

      const prices = {};

      for (const row of result.recordset) {
        prices[`${row.eggType}_${row.exchangeId}`] = Number(row.price);
      }

      return res.json({
        success: true,
        date: exchangeDate,
        prices,
      });
    } catch (error) {
      return sendError(res, error, "تعذر استرجاع الأسعار المحفوظة.");
    }
  }

  /* ---------------------------------------------------------------------- */
  /* SAVE PRICES + AVERAGE + IMMUTABLE HISTORY                              */
  /* ---------------------------------------------------------------------- */

  static async savePrices(req, res) {
    const exchangeDate = req.body?.exchangeDate;
    const submittedPrices = req.body?.prices;

    if (!exchangeDate || !Array.isArray(submittedPrices)) {
      return res.status(400).json({
        success: false,
        message: "تاريخ البورصة وقائمة الأسعار مطلوبان.",
      });
    }

    const createdByUserCode = Number(req.user?.code);

    if (!Number.isInteger(createdByUserCode) || createdByUserCode <= 0) {
      return res.status(401).json({
        success: false,
        message: "تعذر تحديد كود المستخدم المسجل. برجاء تسجيل الدخول مرة أخرى.",
      });
    }

    const pool = await retailPoolPromise;
    const transaction = new sql.Transaction(pool);

    try {
      await transaction.begin();

      const assignmentsResult = await new sql.Request(transaction).query(`
        SELECT
          a.exchange_type_id AS exchangeId,
          a.egg_type AS eggType,
          t.name AS exchangeName,
          t.is_average AS isAverage
        FROM dbo.EggExchangeAssignments a
        INNER JOIN dbo.EggExchangeTypes t
          ON t.id = a.exchange_type_id
        WHERE t.is_active = 1;
      `);

      const assigned = assignmentsResult.recordset;

      const assignmentMap = new Map(
        assigned.map((row) => [`${row.eggType}_${row.exchangeId}`, row]),
      );

      const enteredPrices = new Map();

      for (const item of submittedPrices) {
        const eggType = item?.eggType;
        const exchangeId = Number(item?.exchangeId);
        const price = Number(item?.price);

        if (!validateEggType(eggType)) {
          throw new Error("يوجد نوع بيض غير صحيح.");
        }

        if (!Number.isInteger(exchangeId) || exchangeId <= 0) {
          throw new Error("يوجد رقم بورصة غير صحيح.");
        }

        if (!Number.isFinite(price) || price < 0) {
          throw new Error(
            "تأكد أن جميع الأسعار أرقام صحيحة وأكبر من أو تساوي صفر.",
          );
        }

        const key = `${eggType}_${exchangeId}`;
        const assignment = assignmentMap.get(key);

        if (!assignment || assignment.isAverage) {
          throw new Error("يوجد سعر لبورصة غير مخصصة أو لبورصة المتوسط.");
        }

        if (enteredPrices.has(key)) {
          throw new Error("يوجد سعر مكرر لنفس البورصة ونوع البيض.");
        }

        enteredPrices.set(key, {
          eggType,
          exchangeId,
          exchangeName: assignment.exchangeName,
          price,
          isAverage: false,
        });
      }

      if (!enteredPrices.size) {
        throw new Error("أدخل سعر بورصة واحدًا على الأقل قبل الحفظ.");
      }

      const records = [...enteredPrices.values()];

      for (const type of Object.keys(EGG_TYPES)) {
        const averageAssignment = assigned.find(
          (item) => item.eggType === type && item.isAverage,
        );

        if (!averageAssignment) continue;

        const typePrices = records.filter(
          (item) => item.eggType === type && !item.isAverage,
        );

        if (!typePrices.length) continue;

        const total = typePrices.reduce((sum, item) => sum + item.price, 0);
        const average = total / typePrices.length;

        records.push({
          eggType: type,
          exchangeId: averageAssignment.exchangeId,
          exchangeName: averageAssignment.exchangeName,
          price: average,
          isAverage: true,
        });
      }

      const saveBatchId = randomUUID();

      for (const record of records) {
        await new sql.Request(transaction)
          .input("batchId", sql.UniqueIdentifier, saveBatchId)
          .input("exchangeDate", sql.Date, exchangeDate)
          .input("exchangeId", sql.Int, record.exchangeId)
          .input("exchangeName", sql.NVarChar(100), record.exchangeName)
          .input("eggType", sql.NVarChar(20), record.eggType)
          .input("eggTypeLabel", sql.NVarChar(50), EGG_TYPES[record.eggType])
          .input("price", sql.Decimal(18, 4), record.price)
          .input("isAverage", sql.Bit, record.isAverage)
          .input("createdByUserCode", sql.Int, createdByUserCode).query(`
            INSERT INTO dbo.EggExchangePriceHistory
            (
              save_batch_id,
              exchange_date,
              saved_at,
              exchange_type_id,
              exchange_name_snapshot,
              egg_type,
              egg_type_label_snapshot,
              price,
              is_average,
              created_by_user_code
            )
            VALUES
            (
              @batchId,
              @exchangeDate,
              SYSDATETIME(),
              @exchangeId,
              @exchangeName,
              @eggType,
              @eggTypeLabel,
              @price,
              @isAverage,
              @createdByUserCode
            );
          `);
      }

      await transaction.commit();

      return res.status(201).json({
        success: true,
        message: "تم حفظ الأسعار وإضافة عملية تسجيل جديدة للسجل التاريخي.",
        saveBatchId,
        exchangeDate,
        createdByUserCode,
        records,
      });
    } catch (error) {
      try {
        await transaction.rollback();
      } catch {}

      return sendError(res, error, error.message || "تعذر حفظ أسعار البورصة.");
    }
  }

  /* ---------------------------------------------------------------------- */
  /* PRICE HISTORY                                                          */
  /* ---------------------------------------------------------------------- */

  static async getHistory(req, res) {
    try {
      const { date, type } = req.query;

      if (type && type !== "all" && !validateEggType(type)) {
        return res.status(400).json({
          success: false,
          message: "نوع البيض المحدد غير صحيح.",
        });
      }

      const pool = await retailPoolPromise;
      const request = pool.request();

      let where = "WHERE 1 = 1";

      if (date) {
        request.input("exchangeDate", sql.Date, date);
        where += " AND exchange_date = @exchangeDate";
      }

      if (type && type !== "all") {
        request.input("eggType", sql.NVarChar(20), type);
        where += " AND egg_type = @eggType";
      }

      const result = await request.query(`
        SELECT
          id,
          save_batch_id AS saveBatchId,
          exchange_date AS exchangeDate,
          saved_at AS savedAt,
          exchange_type_id AS exchangeId,
          exchange_name_snapshot AS exchangeName,
          egg_type AS type,
          egg_type_label_snapshot AS typeLabel,
          price,
          is_average AS isAverage,
          created_by_user_code AS createdByUserCode
        FROM dbo.EggExchangePriceHistory
        ${where}
        ORDER BY saved_at DESC, id DESC;
      `);

      const batches = new Map();

      for (const row of result.recordset) {
        const batchId = String(row.saveBatchId);

        if (!batches.has(batchId)) {
          batches.set(batchId, {
            id: batchId,
            exchangeDate: row.exchangeDate,
            savedAt: row.savedAt,
            createdByUserCode: row.createdByUserCode,
            records: [],
          });
        }

        batches.get(batchId).records.push({
          id: row.id,
          type: row.type,
          typeLabel: row.typeLabel,
          exchangeId: row.exchangeId,
          exchangeName: row.exchangeName,
          price: Number(row.price),
          isAverage: Boolean(row.isAverage),
        });
      }

      const history = [...batches.values()].sort(
        (a, b) => new Date(b.savedAt) - new Date(a.savedAt),
      );

      return res.json({
        success: true,
        history,
        totalOperations: history.length,
        totalPrices: result.recordset.length,
      });
    } catch (error) {
      return sendError(res, error, "تعذر تحميل السجل التاريخي.");
    }
  }

  /* ---------------------------------------------------------------------- */
  /* PRODUCT SEARCH - RETAIL + COST PRODUCTS                                */
  /* ---------------------------------------------------------------------- */


  static async searchProduct(req, res) {
    try {
      const barcode = String(req.query.barcode || "").trim();

      if (!barcode) {
        return res.status(400).json({
          success: false,
          message: "اكتب باركود المنتج أولاً.",
        });
      }

      if (barcode.length > 20) {
        return res.status(400).json({
          success: false,
          message: "الباركود غير صحيح.",
        });
      }

      const retailPool = await retailPoolPromise;

      const productResult = await retailPool
        .request()
        .input("barcode", sql.Char(20), barcode).query(`
          SELECT DISTINCT
            LTRIM(RTRIM(iu.barcode)) AS barcode,
            LTRIM(RTRIM(iu.itemean)) AS itemean,
            i.a_name AS product_name,
            iu.unit,
            u.a_name AS unit_name,
            isu.supplierno,
            s.a_name AS supplier_name,
            isu.unitprice AS supplier_unit_price,
            isu.status AS supplier_status
          FROM dbo.sys_item_units iu
          INNER JOIN dbo.sys_item i
            ON i.itemean = iu.itemean
          LEFT JOIN dbo.sys_unit u
            ON u.unit = iu.unit
          LEFT JOIN dbo.sys_item_suppliers isu
            ON isu.itemean = iu.itemean
            AND isu.unit = iu.unit
            AND isu.status = 1
          LEFT JOIN dbo.sys_supplier s
            ON s.supplierno = isu.supplierno
            AND s.status = 1
          WHERE LTRIM(RTRIM(iu.barcode)) = @barcode
            AND (
              isu.supplierno IS NULL
              OR s.supplierno IS NOT NULL
            )
          ORDER BY s.a_name;
        `);

      if (!productResult.recordset.length) {
        return res.status(404).json({
          success: false,
          message: "لم يتم العثور على منتج بهذا الباركود.",
        });
      }

      const first = productResult.recordset[0];
      const suppliersMap = new Map();

      for (const row of productResult.recordset) {
        if (row.supplierno == null || !row.supplier_name) continue;

        const supplierKey = String(row.supplierno);

        if (!suppliersMap.has(supplierKey)) {
          suppliersMap.set(supplierKey, {
            id: row.supplierno,
            name: row.supplier_name,
            unitPrice: row.supplier_unit_price,
            status: row.supplier_status,
          });
        }
      }

      const administrationPool =
        await retailPoolPromise;

      const costProductResult = await administrationPool
        .request()
        .input("barcode", sql.VarChar(50), first.barcode).query(`
          SELECT TOP 1
            Id AS costProductId,
            Barcode AS costBarcode,
            ExchangeType AS eggType
          FROM dbo.CostProducts
          WHERE LTRIM(RTRIM(Barcode)) = @barcode;
        `);

      return res.json({
        success: true,
        product: {
          barcode: first.barcode,
          itemean: first.itemean,
          name: first.product_name,
          unit: first.unit,
          unitName: first.unit_name,
          costProductId:
            costProductResult.recordset[0]?.costProductId || null,
          isAddedToCostProducts: costProductResult.recordset.length > 0,
          eggType: costProductResult.recordset[0]?.eggType || null,
          suppliers: [...suppliersMap.values()],
        },
      });
    } catch (error) {
      return sendError(
        res,
        error,
        "تعذر البحث عن المنتج أو قراءة تصنيفه من CostProducts.",
      );
    }
  }


  /* ---------------------------------------------------------------------- */
  /* ADD PRODUCT TO COST PRODUCTS                                           */
  /* ---------------------------------------------------------------------- */

  /* ---------------------------------------------------------------------- */
  /* ADD PRODUCT TO COST PRODUCTS + SUPPLIERS                               */
  /* ---------------------------------------------------------------------- */

  static async addProductToCostProducts(req, res) {
    const barcode = String(req.body?.barcode || "").trim();

    if (!barcode || barcode.length > 20) {
      return res.status(400).json({
        success: false,
        message: "الباركود غير صحيح.",
      });
    }

    let transaction;

    try {
      /* ------------------------------------------------------------------ */
      /* 1. قراءة بيانات المنتج من Retail                                   */
      /* ------------------------------------------------------------------ */

      const retailPool = await retailPoolPromise;

      const productResult = await retailPool
        .request()
        .input("barcode", sql.Char(20), barcode)
        .query(`
          SELECT TOP 1
            LTRIM(RTRIM(iu.barcode)) AS barcode,
            LTRIM(RTRIM(iu.itemean)) AS itemean,
            i.a_name AS productName,
            iu.unit,
            u.a_name AS unitName
          FROM dbo.sys_item_units iu
          INNER JOIN dbo.sys_item i
            ON i.itemean = iu.itemean
          LEFT JOIN dbo.sys_unit u
            ON u.unit = iu.unit
          WHERE LTRIM(RTRIM(iu.barcode)) = @barcode
          ORDER BY iu.unit;
        `);

      if (!productResult.recordset.length) {
        return res.status(404).json({
          success: false,
          message: "لم يتم العثور على المنتج في Retail.",
        });
      }

      const product = productResult.recordset[0];

      if (!product.unitName) {
        return res.status(400).json({
          success: false,
          message: "لم يتم تحديد اسم وحدة المنتج في Retail.",
        });
      }

      /* ------------------------------------------------------------------ */
      /* 2. قراءة الموردين النشطين المرتبطين بالباركود من Retail             */
      /* ------------------------------------------------------------------ */

      const suppliersResult = await retailPool
        .request()
        .input("barcode", sql.Char(20), product.barcode)
        .query(`
          SELECT DISTINCT
            isu.supplierno AS supplierId,
            s.a_name AS supplierName
          FROM dbo.sys_item_units iu
          INNER JOIN dbo.sys_item_suppliers isu
            ON isu.itemean = iu.itemean
            AND isu.unit = iu.unit
          INNER JOIN dbo.sys_supplier s
            ON s.supplierno = isu.supplierno
          WHERE LTRIM(RTRIM(iu.barcode)) = @barcode
            AND isu.status = 1
            AND s.status = 1
            AND isu.supplierno IS NOT NULL
          ORDER BY s.a_name;
        `);

      const suppliers = suppliersResult.recordset
        .filter((supplier) => Number.isInteger(Number(supplier.supplierId)))
        .map((supplier) => ({
          id: Number(supplier.supplierId),
          name: supplier.supplierName,
        }));

      /* ------------------------------------------------------------------ */
      /* 3. بدء Transaction في قاعدة جملة ماركت                             */
      /* ------------------------------------------------------------------ */

      const pool = await retailPoolPromise;

      transaction = new sql.Transaction(
        pool,
        sql.ISOLATION_LEVEL.SERIALIZABLE,
      );

      await transaction.begin();

      /* ------------------------------------------------------------------ */
      /* 4. البحث عن المنتج أو إضافته                                       */
      /* ------------------------------------------------------------------ */

      const existingResult = await new sql.Request(transaction)
        .input("barcode", sql.VarChar(50), product.barcode)
        .query(`
          SELECT TOP 1
            Id AS costProductId,
            Barcode AS barcode,
            Itemean AS itemean,
            ProductName AS productName,
            ProductCategory AS productCategory,
            BaseUnit AS baseUnit,
            ExchangeType AS eggType,
            CreatedAt AS createdAt,
            UpdatedAt AS updatedAt
          FROM dbo.CostProducts WITH (UPDLOCK, HOLDLOCK)
          WHERE LTRIM(RTRIM(Barcode)) = @barcode;
        `);

      let costProduct;
      let alreadyAdded = false;

      if (existingResult.recordset.length) {
        costProduct = existingResult.recordset[0];
        alreadyAdded = true;
      } else {
        const insertResult = await new sql.Request(transaction)
          .input("itemean", sql.Char(13), product.itemean)
          .input("barcode", sql.VarChar(50), product.barcode)
          .input("productName", sql.NVarChar(500), product.productName)
          .input("productCategory", sql.VarChar(20), "EGG")
          .input("baseUnit", sql.VarChar(20), product.unitName)
          .query(`
            INSERT INTO dbo.CostProducts
            (
              ProductCode,
              Itemean,
              Barcode,
              ProductName,
              ProductCategory,
              ExchangeType,
              BaseUnit,
              IsActive,
              CreatedAt
            )
            OUTPUT
              INSERTED.Id AS costProductId,
              INSERTED.Barcode AS barcode,
              INSERTED.Itemean AS itemean,
              INSERTED.ProductName AS productName,
              INSERTED.ProductCategory AS productCategory,
              INSERTED.BaseUnit AS baseUnit,
              INSERTED.ExchangeType AS eggType,
              INSERTED.CreatedAt AS createdAt,
              INSERTED.UpdatedAt AS updatedAt
            VALUES
            (
              NULL,
              @itemean,
              @barcode,
              @productName,
              @productCategory,
              NULL,
              @baseUnit,
              1,
              SYSDATETIME()
            );
          `);

        costProduct = insertResult.recordset[0];
      }

      if (!costProduct?.costProductId) {
        throw new Error("تعذر تحديد رقم المنتج في نظام التكلفة.");
      }

      /* ------------------------------------------------------------------ */
      /* 5. إضافة روابط الموردين الناقصة فقط                                */
      /* ------------------------------------------------------------------ */

      let addedSuppliersCount = 0;
      let existingSuppliersCount = 0;

      for (const supplier of suppliers) {
        const supplierResult = await new sql.Request(transaction)
          .input("productId", sql.BigInt, costProduct.costProductId)
          .input("supplierId", sql.Int, supplier.id)
          .query(`
            IF EXISTS
            (
              SELECT 1
              FROM dbo.CostProductSuppliers WITH (UPDLOCK, HOLDLOCK)
              WHERE ProductId = @productId
                AND SupplierId = @supplierId
            )
            BEGIN
              SELECT CAST(0 AS BIT) AS wasInserted;
            END
            ELSE
            BEGIN
              INSERT INTO dbo.CostProductSuppliers
              (
                ProductId,
                SupplierId,
                IsActive,
                IsPreferred,
                CreatedAt
              )
              VALUES
              (
                @productId,
                @supplierId,
                1,
                0,
                SYSDATETIME()
              );

              SELECT CAST(1 AS BIT) AS wasInserted;
            END;
          `);

        if (supplierResult.recordset[0]?.wasInserted) {
          addedSuppliersCount++;
        } else {
          existingSuppliersCount++;
        }
      }

      /* ------------------------------------------------------------------ */
      /* 6. قراءة روابط الموردين النهائية                                   */
      /* ------------------------------------------------------------------ */

      const linkedSuppliersResult = await new sql.Request(transaction)
        .input("productId", sql.BigInt, costProduct.costProductId)
        .query(`
          SELECT
            Id AS id,
            ProductId AS productId,
            SupplierId AS supplierId,
            IsActive AS isActive,
            IsPreferred AS isPreferred,
            CreatedAt AS createdAt
          FROM dbo.CostProductSuppliers
          WHERE ProductId = @productId
          ORDER BY IsPreferred DESC, SupplierId;
        `);

      /* ------------------------------------------------------------------ */
      /* 7. اعتماد العملية                                                  */
      /* ------------------------------------------------------------------ */

      await transaction.commit();

      return res.status(alreadyAdded ? 200 : 201).json({
        success: true,
        alreadyAdded,
        message: alreadyAdded
          ? "المنتج مضاف بالفعل، وتمت مراجعة روابط الموردين وإضافة الروابط الناقصة."
          : "تمت إضافة المنتج إلى نظام التكلفة وربط الموردين النشطين بنجاح.",

        product: costProduct,

        suppliers: {
          retailActiveCount: suppliers.length,
          addedCount: addedSuppliersCount,
          alreadyLinkedCount: existingSuppliersCount,
          links: linkedSuppliersResult.recordset,
        },
      });
    } catch (error) {
      if (transaction) {
        try {
          await transaction.rollback();
        } catch (rollbackError) {
          console.error(
            "[EggDailyExchange] Transaction rollback error:",
            rollbackError,
          );
        }
      }

      console.error("[EggDailyExchange] addProductToCostProducts error:", {
        number: error.number,
        message: error.message,
        originalError: error.originalError?.message,
        precedingErrors: error.precedingErrors?.map((e) => ({
          number: e.number,
          message: e.message,
        })),
      });

      return res.status(500).json({
        success: false,
        message: "تعذر إضافة المنتج أو ربط الموردين بنظام التكلفة.",
        error:
          process.env.NODE_ENV === "development"
            ? error.message
            : undefined,
      });
    }
  }

  /* ---------------------------------------------------------------------- */
  /* SAVE PRODUCT EGG TYPE - CostProducts.ExchangeType                      */
  /* ---------------------------------------------------------------------- */

  static async saveProductType(req, res) {
    try {
      const barcode = String(req.body?.barcode || "").trim();
      const eggType = req.body?.eggType;

      if (!barcode || barcode.length > 20 || !validateEggType(eggType)) {
        return res.status(400).json({
          success: false,
          message: "الباركود أو نوع البيض غير صحيح.",
        });
      }

      // التأكد أن الباركود موجود فعليًا في Retail.
      const retailPool = await retailPoolPromise;

      const productResult = await retailPool
        .request()
        .input("barcode", sql.Char(20), barcode).query(`
          SELECT TOP 1
            LTRIM(RTRIM(barcode)) AS barcode
          FROM dbo.sys_item_units
          WHERE LTRIM(RTRIM(barcode)) = @barcode;
        `);

      if (!productResult.recordset.length) {
        return res.status(404).json({
          success: false,
          message: "الباركود غير موجود في قاعدة بيانات المنتجات.",
        });
      }

      const actualBarcode = productResult.recordset[0].barcode;
      const pool = await retailPoolPromise;
      const exchangeType = eggType.toUpperCase();

      const result = await pool
        .request()
        .input("barcode", sql.VarChar(50), actualBarcode)
        .input("exchangeType", sql.VarChar(10), exchangeType).query(`
          UPDATE dbo.CostProducts
          SET
            ExchangeType = @exchangeType,
            UpdatedAt = SYSDATETIME()
          OUTPUT
            INSERTED.Id AS costProductId,
            INSERTED.Barcode AS barcode,
            INSERTED.ExchangeType AS eggType,
            INSERTED.UpdatedAt AS updatedAt
          WHERE LTRIM(RTRIM(Barcode)) = @barcode;
        `);

      if (!result.recordset.length) {
        return res.status(409).json({
          success: false,
          message:
            "المنتج غير مضاف إلى CostProducts. أضف المنتج أولاً ثم حدد نوع البيض.",
        });
      }

      return res.json({
        success: true,
        message: "تم حفظ نوع البيض في CostProducts بنجاح.",
        productType: result.recordset[0],
      });
    } catch (error) {
      if (error.number === 547) {
        return res.status(400).json({
          success: false,
          message:
            "قاعدة البيانات رفضت نوع البيض بسبب قيد ExchangeType. راجع القيم المسموح بها في القيد.",
        });
      }

      return sendError(res, error, "تعذر حفظ نوع البيض في CostProducts.");
    }
  }

  /* ---------------------------------------------------------------------- */
  /* LINKED EGG PRODUCTS HISTORY                                            */
  /* ---------------------------------------------------------------------- */

  static async getLinkedProducts(req, res) {
    try {
      // أولاً: قراءة المنتجات المرتبطة بأنواع البيض من قاعدة التكلفة.
      const administrationPool =
        await retailPoolPromise;

      const costResult = await administrationPool.request().query(`
        SELECT
          Id AS costProductId,
          LTRIM(RTRIM(Barcode)) AS barcode,
          ProductName AS productName,
          BaseUnit AS baseUnit,
          ExchangeType AS eggType,
          CreatedAt AS createdAt,
          UpdatedAt AS updatedAt
        FROM dbo.CostProducts
        WHERE ProductCategory = 'EGG'
          AND UPPER(LTRIM(RTRIM(ExchangeType))) IN (
            'WHITE',
            'RED',
            'BALADI'
          )
        ORDER BY UpdatedAt DESC, CreatedAt DESC, Id DESC;
      `);

      const costProducts = costResult.recordset;

      if (!costProducts.length) {
        return res.json({
          success: true,
          products: [],
          total: 0,
        });
      }

      // تجهيز الباركودات الفريدة.
      const barcodes = [
        ...new Set(
          costProducts
            .map((item) => String(item.barcode || "").trim())
            .filter(Boolean),
        ),
      ];

      if (!barcodes.length) {
        return res.json({
          success: true,
          products: [],
          total: 0,
        });
      }

      // ثانياً: قراءة بيانات المنتجات والموردين من Retail.
      const retailPool = await retailPoolPromise;
      const retailRequest = retailPool.request();

      const barcodeParams = barcodes.map((barcode, index) => {
        retailRequest.input(`barcode${index}`, sql.Char(20), barcode);
        return `@barcode${index}`;
      });

      const retailResult = await retailRequest.query(`
        SELECT DISTINCT
          LTRIM(RTRIM(iu.barcode)) AS barcode,
          LTRIM(RTRIM(iu.itemean)) AS itemean,
          i.a_name AS productName,
          iu.unit,
          u.a_name AS unitName,
          isu.supplierno,
          s.a_name AS supplierName
        FROM dbo.sys_item_units iu
        INNER JOIN dbo.sys_item i
          ON i.itemean = iu.itemean
        LEFT JOIN dbo.sys_unit u
          ON u.unit = iu.unit
        LEFT JOIN dbo.sys_item_suppliers isu
          ON isu.itemean = iu.itemean
          AND isu.unit = iu.unit
        LEFT JOIN dbo.sys_supplier s
          ON s.supplierno = isu.supplierno
        WHERE LTRIM(RTRIM(iu.barcode)) IN (
          ${barcodeParams.join(",")}
        )
        ORDER BY
          LTRIM(RTRIM(iu.barcode)),
          s.a_name;
      `);

      // تجميع بيانات Retail حسب الباركود.
      const retailProductsMap = new Map();

      for (const row of retailResult.recordset) {
        const barcode = String(row.barcode || "").trim();

        if (!retailProductsMap.has(barcode)) {
          retailProductsMap.set(barcode, {
            itemean: row.itemean,
            name: row.productName,
            unit: row.unit,
            unitName: row.unitName,
            suppliers: [],
            suppliersMap: new Set(),
          });
        }

        const product = retailProductsMap.get(barcode);

        if (row.supplierno != null) {
          const supplierKey = String(row.supplierno);

          if (!product.suppliersMap.has(supplierKey)) {
            product.suppliersMap.add(supplierKey);

            product.suppliers.push({
              id: row.supplierno,
              name: row.supplierName,
            });
          }
        }
      }

      const eggTypeLabels = {
        WHITE: "بيض أبيض",
        RED: "بيض أحمر",
        BALADI: "بيض بلدي",
      };

      const eggTypeValues = {
        WHITE: "white",
        RED: "red",
        BALADI: "baladi",
      };

      // دمج بيانات قاعدة التكلفة مع بيانات Retail.
      const products = costProducts.map((costProduct) => {
        const barcode = String(costProduct.barcode || "").trim();
        const retailProduct = retailProductsMap.get(barcode) || {};

        const normalizedType = String(costProduct.eggType || "")
          .trim()
          .toUpperCase();

        return {
          costProductId: costProduct.costProductId,
          barcode,
          itemean: retailProduct.itemean || null,
          name: retailProduct.name || costProduct.productName || "",
          unit: retailProduct.unit || null,
          unitName: retailProduct.unitName || costProduct.baseUnit || "",
          eggType: eggTypeValues[normalizedType] || "",
          eggTypeCode: normalizedType,
          eggTypeLabel: eggTypeLabels[normalizedType] || "",
          suppliers: retailProduct.suppliers || [],
          suppliersCount: retailProduct.suppliers?.length || 0,
          createdAt: costProduct.createdAt,
          updatedAt: costProduct.updatedAt,
        };
      });

      return res.json({
        success: true,
        products,
        total: products.length,
      });
    } catch (error) {
      return sendError(
        res,
        error,
        "تعذر تحميل سجل المنتجات المرتبطة بأنواع البيض.",
      );
    }
  }
}

export default EggDailyExchangeController;
