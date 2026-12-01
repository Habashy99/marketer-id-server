import { retailPoolPromise, sql } from "../config/db.js";
import { recalculateExchangeCosts } from "../services/costRecalculationService.js";

class DailyExchangeController {
  /* ====================================================================== */
  /* GET ALL DAILY EXCHANGES                                                */
  /* ====================================================================== */

  static async getExchanges(req, res) {
    try {
      const pool = await retailPoolPromise;

      const [exchangesResult, productsResult, suppliersResult] =
        await Promise.all([
          pool.request().query(`
          SELECT
            Id,
            ExchangeDate,
            WhitePrice,
            BaladiPrice,
            Notes,
            CreatedBy,
            CreatedAt,
            UpdatedAt
          FROM dbo.DailyExchanges
          ORDER BY ExchangeDate DESC;
        `),

          pool.request().query(`
          SELECT
            dep.Id AS ExchangeProductId,
            dep.ExchangeId,
            dep.ProductId,
            dep.ExchangeType,
            cp.ProductCode,
            cp.Itemean,
            cp.Barcode,
            cp.ProductName,
            cp.BaseUnit,
            cp.ProductCategory
          FROM dbo.DailyExchangeProducts dep
          INNER JOIN dbo.CostProducts cp
            ON cp.Id = dep.ProductId
          ORDER BY dep.Id;
        `),

          pool.request().query(`
          SELECT
            ProductId,
            SupplierId,
            IsPreferred
          FROM dbo.CostProductSuppliers
          WHERE IsActive = 1
          ORDER BY ProductId, IsPreferred DESC;
        `),
        ]);

      /* -------------------------------------------------------------- */
      /* Get Supplier Names                                              */
      /* -------------------------------------------------------------- */

      const supplierIds = [
        ...new Set(
          suppliersResult.recordset.map((row) => Number(row.SupplierId)),
        ),
      ];

      const supplierNamesMap = new Map();

      if (supplierIds.length > 0) {
        const supplierRequest = pool.request();

        const parameters = supplierIds.map((id, index) => {
          const parameterName = `supplier${index}`;

          supplierRequest.input(parameterName, sql.Int, id);

          return `@${parameterName}`;
        });

        const retailSuppliersResult = await supplierRequest.query(`
          SELECT
            supplierno,
            a_name
          FROM dbo.sys_supplier
          WHERE supplierno IN (${parameters.join(",")});
        `);

        for (const row of retailSuppliersResult.recordset) {
          supplierNamesMap.set(
            Number(row.supplierno),
            String(row.a_name || "").trim(),
          );
        }
      }

      /* -------------------------------------------------------------- */
      /* Suppliers Map                                                   */
      /* -------------------------------------------------------------- */

      const suppliersMap = new Map();

      for (const row of suppliersResult.recordset) {
        const productId = Number(row.ProductId);
        const supplierId = Number(row.SupplierId);

        if (!suppliersMap.has(productId)) {
          suppliersMap.set(productId, []);
        }

        suppliersMap.get(productId).push({
          supplierId,
          supplierName:
            supplierNamesMap.get(supplierId) || `مورد رقم ${supplierId}`,
          isPreferred: Boolean(row.IsPreferred),
        });
      }

      /* -------------------------------------------------------------- */
      /* Products Map                                                    */
      /* -------------------------------------------------------------- */

      const productsMap = new Map();

      for (const row of productsResult.recordset) {
        const exchangeId = Number(row.ExchangeId);
        const productId = Number(row.ProductId);

        if (!productsMap.has(exchangeId)) {
          productsMap.set(exchangeId, []);
        }

        productsMap.get(exchangeId).push({
          id: Number(row.ExchangeProductId),
          productId,
          barcode: String(row.Barcode || "").trim(),
          itemean: String(row.Itemean || "").trim(),
          name: row.ProductName,
          unit: row.BaseUnit,
          unitName: row.BaseUnit,
          type: row.ExchangeType === "BALADI" ? "baladi" : "white",
          suppliers: suppliersMap.get(productId) || [],
          productCategory: row.ProductCategory,
        });
      }

      /* -------------------------------------------------------------- */
      /* Exchanges Response                                              */
      /* -------------------------------------------------------------- */

      const today = new Date().toISOString().slice(0, 10);

      const exchanges = exchangesResult.recordset.map((row) => {
        const date =
          row.ExchangeDate instanceof Date
            ? row.ExchangeDate.toISOString().slice(0, 10)
            : String(row.ExchangeDate).slice(0, 10);

        return {
          id: Number(row.Id),
          date,
          whitePrice: String(row.WhitePrice),
          baladiPrice: String(row.BaladiPrice),
          notes: row.Notes || "",
          createdBy: row.CreatedBy ?? null,
          createdAt: row.CreatedAt,
          updatedAt: row.UpdatedAt,
          status: date >= today ? "active" : "ended",
          products: productsMap.get(Number(row.Id)) || [],
        };
      });

      return res.json({
        success: true,
        exchanges,
      });
    } catch (error) {
      console.error("Get daily exchanges error:", error);

      return res.status(500).json({
        success: false,
        message: "حدث خطأ أثناء تحميل البورصات اليومية",
        error:
          process.env.NODE_ENV !== "production" ? error.message : undefined,
      });
    }
  }

  /* ====================================================================== */
  /* CREATE OR UPDATE DAILY EXCHANGE                                        */
  /* CREATE NEW EXCHANGE WITH ALL ACTIVE POULTRY PRODUCTS                   */
  /* ====================================================================== */

  static async saveExchange(req, res) {
    let transaction;
    let transactionStarted = false;

    try {
      const pool = await retailPoolPromise;

      const exchangeDate = String(req.body.date || "").trim();
      const whitePrice = Number(req.body.whitePrice);
      const baladiPrice = Number(req.body.baladiPrice);

      const notes = req.body.notes ? String(req.body.notes).trim() : null;

      // Creator must come from authenticated user, not request body.
      const createdBy = Number(req.user?.code);

      /* -------------------------------------------------------------- */
      /* 1. Validation                                                   */
      /* -------------------------------------------------------------- */

      if (!/^\d{4}-\d{2}-\d{2}$/.test(exchangeDate)) {
        return res.status(400).json({
          success: false,
          message: "تاريخ البورصة غير صحيح",
        });
      }

      const parsedDate = new Date(`${exchangeDate}T00:00:00.000Z`);

      if (
        Number.isNaN(parsedDate.getTime()) ||
        parsedDate.toISOString().slice(0, 10) !== exchangeDate
      ) {
        return res.status(400).json({
          success: false,
          message: "تاريخ البورصة غير صحيح",
        });
      }

      if (
        !Number.isFinite(whitePrice) ||
        !Number.isFinite(baladiPrice) ||
        whitePrice <= 0 ||
        baladiPrice <= 0
      ) {
        return res.status(400).json({
          success: false,
          message: "يجب إدخال سعر صحيح وأكبر من صفر للنوعين",
        });
      }

      if (notes && notes.length > 500) {
        return res.status(400).json({
          success: false,
          message: "الملاحظات يجب ألا تتجاوز 500 حرف",
        });
      }

      if (
        req.user?.code === undefined ||
        req.user?.code === null ||
        String(req.user.code).trim() === "" ||
        !Number.isSafeInteger(createdBy) ||
        createdBy <= 0
      ) {
        return res.status(401).json({
          success: false,
          message: "تعذر تحديد كود الموظف المسجل دخوله",
        });
      }

      /* -------------------------------------------------------------- */
      /* 2. Start Transaction                                            */
      /* -------------------------------------------------------------- */

      transaction = new sql.Transaction(pool);

      await transaction.begin();
      transactionStarted = true;

      const request = new sql.Request(transaction);

      request.input("exchangeDate", sql.Date, exchangeDate);
      request.input("whitePrice", sql.Decimal(18, 3), whitePrice);
      request.input("baladiPrice", sql.Decimal(18, 3), baladiPrice);
      request.input("notes", sql.NVarChar(500), notes);
      request.input("createdBy", sql.NVarChar(50), String(createdBy).trim());

      /* -------------------------------------------------------------- */
      /* 3. Create Or Update Exchange                                    */
      /* 4. Copy Active Poultry Products For New Exchange                */
      /* -------------------------------------------------------------- */

      const result = await request.query(`
        SET NOCOUNT ON;

        DECLARE @ExchangeId BIGINT;
        DECLARE @IsNewExchange BIT = 0;
        DECLARE @InsertedProducts INT = 0;

        /* Find existing exchange */

        SELECT @ExchangeId = Id
        FROM dbo.DailyExchanges WITH (UPDLOCK, HOLDLOCK)
        WHERE ExchangeDate = @exchangeDate;

        /* Create new exchange */

        IF @ExchangeId IS NULL
        BEGIN
          INSERT INTO dbo.DailyExchanges
          (
            ExchangeDate,
            WhitePrice,
            BaladiPrice,
            Notes,
            CreatedBy
          )
          VALUES
          (
            @exchangeDate,
            @whitePrice,
            @baladiPrice,
            @notes,
            @createdBy
          );

          SET @ExchangeId = SCOPE_IDENTITY();
          SET @IsNewExchange = 1;

          /* Copy active poultry products */

          INSERT INTO dbo.DailyExchangeProducts
          (
            ExchangeId,
            ProductId,
            ExchangeType
          )
          SELECT
            @ExchangeId,
            cp.Id,

            CASE
              WHEN UPPER(
                LTRIM(RTRIM(
                  COALESCE(
                    latest.ExchangeType,
                    cp.ExchangeType,
                    'WHITE'
                  )
                ))
              ) = 'BALADI'
                THEN 'BALADI'
              ELSE 'WHITE'
            END

          FROM dbo.CostProducts cp

          OUTER APPLY (
            SELECT TOP (1)
              dep.ExchangeType
            FROM dbo.DailyExchangeProducts dep
            INNER JOIN dbo.DailyExchanges de
              ON de.Id = dep.ExchangeId
            WHERE dep.ProductId = cp.Id
            ORDER BY
              de.ExchangeDate DESC,
              dep.Id DESC
          ) latest

          WHERE cp.IsActive = 1
            AND cp.ProductCategory = 'POULTRY'

            AND NOT EXISTS (
              SELECT 1
              FROM dbo.DailyExchangeProducts existing
                WITH (UPDLOCK, HOLDLOCK)
              WHERE existing.ExchangeId = @ExchangeId
                AND existing.ProductId = cp.Id
            );

          SET @InsertedProducts = @@ROWCOUNT;
        END

        /* Update existing exchange */

        ELSE
        BEGIN
          UPDATE dbo.DailyExchanges
          SET
            WhitePrice = @whitePrice,
            BaladiPrice = @baladiPrice,
            Notes = @notes,
            UpdatedAt = SYSDATETIME()
          WHERE Id = @ExchangeId;
        END;

        /* Return exchange information */

        SELECT
          de.Id,
          de.ExchangeDate,
          de.WhitePrice,
          de.BaladiPrice,
          de.Notes,
          de.CreatedBy,
          de.CreatedAt,
          de.UpdatedAt,
          @IsNewExchange AS IsNewExchange,
          @InsertedProducts AS InsertedProducts,
          (
            SELECT COUNT_BIG(*)
            FROM dbo.DailyExchangeProducts dep
            WHERE dep.ExchangeId = de.Id
          ) AS ProductCount
        FROM dbo.DailyExchanges de
        WHERE de.Id = @ExchangeId;
      `);

      const row = result.recordset?.[0];

      if (!row) {
        throw new Error("تعذر استرجاع بيانات البورصة بعد الحفظ");
      }

      const exchangeId = Number(row.Id);

      const date =
        row.ExchangeDate instanceof Date
          ? row.ExchangeDate.toISOString().slice(0, 10)
          : String(row.ExchangeDate).slice(0, 10);

      const isNewExchange = Boolean(row.IsNewExchange);
      const insertedProducts = Number(row.InsertedProducts || 0);
      const productCount = Number(row.ProductCount || 0);

      /* -------------------------------------------------------------- */
      /* 5. Commit Transaction                                          */
      /* -------------------------------------------------------------- */

      await transaction.commit();
      transactionStarted = false;

      /* -------------------------------------------------------------- */
      /* 6. Recalculate Exchange Costs                                  */
      /* -------------------------------------------------------------- */

      let recalculation;

      try {
        recalculation = await recalculateExchangeCosts(exchangeId);
      } catch (recalculationError) {
        console.error(
          "Daily exchange cost recalculation failed:",
          recalculationError,
        );

        return res.status(500).json({
          success: false,
          exchangeSaved: true,
          recalculationFailed: true,
          message: "تم حفظ البورصة وربط المنتجات، لكن فشلت إعادة حساب التكاليف",
          error:
            process.env.NODE_ENV !== "production"
              ? recalculationError.message
              : undefined,
          exchange: {
            id: exchangeId,
            date,
            whitePrice: String(row.WhitePrice),
            baladiPrice: String(row.BaladiPrice),
            notes: row.Notes || "",
            createdBy: row.CreatedBy ?? null,
            createdAt: row.CreatedAt,
            updatedAt: row.UpdatedAt,
            isNewExchange,
            insertedProducts,
            productCount,
            products: [],
          },
        });
      }

      /* -------------------------------------------------------------- */
      /* 7. Success Response                                            */
      /* -------------------------------------------------------------- */

      return res.json({
        success: true,

        message: isNewExchange
          ? `تم إنشاء البورصة بنجاح وربط ${insertedProducts} منتج تلقائيًا`
          : "تم تحديث أسعار البورصة اليومية بنجاح",

        exchange: {
          id: exchangeId,
          date,
          whitePrice: String(row.WhitePrice),
          baladiPrice: String(row.BaladiPrice),
          notes: row.Notes || "",
          createdBy: row.CreatedBy ?? null,
          createdAt: row.CreatedAt,
          updatedAt: row.UpdatedAt,

          isNewExchange,
          insertedProducts,
          productCount,

          products: [],
          recalculation,
        },
      });
    } catch (error) {
      if (transactionStarted && transaction) {
        try {
          await transaction.rollback();
        } catch (rollbackError) {
          console.error("Save exchange rollback error:", rollbackError.message);
        }
      }

      console.error("Save daily exchange error:", error);

      return res.status(500).json({
        success: false,
        message: "حدث خطأ أثناء حفظ البورصة اليومية",
        error:
          process.env.NODE_ENV !== "production" ? error.message : undefined,
      });
    }
  }

  /* ====================================================================== */
  /* GET PRODUCT BY BARCODE / EAN / SCALE ID / NAME                         */
  /* ====================================================================== */

  /* ====================================================================== */
  /* GET PRODUCT BY BARCODE / EAN / SCALE ID / NAME                         */
  /* ====================================================================== */

  /* ====================================================================== */
  /* GET PRODUCT BY BARCODE / EAN / SCALE ID / NAME                         */
  /* ====================================================================== */

  static async getProductByBarcode(req, res) {
    try {
      const search = String(req.params.barcode || "").trim();

      if (!search) {
        return res.status(400).json({
          success: false,
          message: "من فضلك أدخل باركود أو اسم المنتج أو رقم الميزان",
        });
      }

      const pool = await retailPoolPromise;

      let itemean = null;
      let selectedScale = null;
      let searchMode = "name";

      const isNumeric = /^\d+$/.test(search);

      /* ------------------------------------------------------------------ */
      /* 1. Search by Scale ID                                              */
      /* ------------------------------------------------------------------ */

      if (isNumeric) {
        const scaleLookup = await pool
          .request()
          .input("scaleId", sql.Int, Number(search)).query(`
          SELECT TOP (1)
            scale_id,
            LTRIM(RTRIM(itemean)) AS itemean,
            LTRIM(RTRIM(barcode)) AS barcode,
            unit
          FROM dbo.sys_item_scales
          WHERE scale_id = @scaleId;
        `);

        if (scaleLookup.recordset.length) {
          selectedScale = scaleLookup.recordset[0];
          itemean = selectedScale.itemean;
          searchMode = "scale";
        }
      }

      /* ------------------------------------------------------------------ */
      /* 2. Search by Exact Barcode or EAN                                 */
      /* ------------------------------------------------------------------ */

      if (!itemean) {
        const codeLookup = await pool
          .request()
          .input("search", sql.VarChar(150), search).query(`
          SELECT TOP (1)
            LTRIM(RTRIM(itemean)) AS itemean
          FROM dbo.sys_item_units
          WHERE LTRIM(RTRIM(barcode)) = @search
             OR LTRIM(RTRIM(itemean)) = @search;
        `);

        if (codeLookup.recordset.length) {
          itemean = codeLookup.recordset[0].itemean;

          searchMode = "barcode";
        }
      }

      /* ------------------------------------------------------------------ */
      /* 3. Search by Product Name                                          */
      /* ------------------------------------------------------------------ */

      if (!itemean) {
        const nameLookup = await pool
          .request()
          .input("search", sql.NVarChar(150), search).query(`
          SELECT TOP (1)
            LTRIM(RTRIM(i.itemean)) AS itemean
          FROM dbo.sys_item i
          WHERE i.a_name LIKE N'%' + @search + N'%'
          ORDER BY
            CASE
              WHEN i.a_name = @search THEN 0
              WHEN i.a_name LIKE @search + N'%' THEN 1
              ELSE 2
            END;
        `);

        if (nameLookup.recordset.length) {
          itemean = nameLookup.recordset[0].itemean;
          searchMode = "name";
        }
      }

      /* ------------------------------------------------------------------ */
      /* 4. Product Not Found                                               */
      /* ------------------------------------------------------------------ */

      if (!itemean) {
        return res.status(404).json({
          success: false,
          message: "لم يتم العثور على المنتج",
        });
      }

      /* ------------------------------------------------------------------ */
      /* 5. Get Units, Prices and Suppliers                                 */
      /* ------------------------------------------------------------------ */

      const [unitsResult, scalesResult] = await Promise.all([
        pool.request().input("itemean", sql.Char(20), itemean).query(`
          SELECT
            LTRIM(RTRIM(iu.barcode)) AS barcode,
            LTRIM(RTRIM(iu.itemean)) AS itemean,
            i.a_name AS product_name,
            iu.unit,
            u.a_name AS unit_name,
            iu.costprice,
            iu.retailprice,
            iu.old_costprice,
            iu.old_retailprice,
            iu.suggested_price,
            iu.wholeprice,
            iu.Whole_cost_price,
            iu.discountvalue,
            s.supplierno,
            s.a_name AS supplier_name
          FROM dbo.sys_item_units iu
          INNER JOIN dbo.sys_item i
            ON i.itemean = iu.itemean
          LEFT JOIN dbo.sys_unit u
            ON u.unit = iu.unit
          LEFT JOIN dbo.sys_item_suppliers isp
            ON isp.barcode = iu.barcode
            AND isp.itemean = iu.itemean
            AND isp.unit = iu.unit
            AND isp.status = 1
          LEFT JOIN dbo.sys_supplier s
            ON s.supplierno = isp.supplierno
            AND s.status = 1
          WHERE iu.itemean = @itemean
          ORDER BY s.a_name;
        `),

        pool.request().input("itemean", sql.Char(20), itemean).query(`
          SELECT
            sc.*,
            LTRIM(RTRIM(sc.barcode)) AS selected_barcode,
            u.a_name AS unit_name
          FROM dbo.sys_item_scales sc
          LEFT JOIN dbo.sys_unit u
            ON u.unit = sc.unit
          WHERE sc.itemean = @itemean
          ORDER BY sc.scale_id, sc.unit;
        `),
      ]);

      if (!unitsResult.recordset.length) {
        return res.status(404).json({
          success: false,
          message: "لم يتم العثور على وحدات المنتج",
        });
      }

      const rows = unitsResult.recordset;

      /* ------------------------------------------------------------------ */
      /* 6. Select Exact Matching Unit                                      */
      /* ------------------------------------------------------------------ */

      let selectedUnit = null;

      if (searchMode === "scale" && selectedScale) {
        selectedUnit = rows.find((row) => {
          return (
            String(row.barcode || "").trim() ===
              String(selectedScale.barcode || "").trim() &&
            String(row.unit) === String(selectedScale.unit)
          );
        });

        // Fallback: match barcode only
        if (!selectedUnit) {
          selectedUnit = rows.find(
            (row) =>
              String(row.barcode || "").trim() ===
              String(selectedScale.barcode || "").trim(),
          );
        }
      } else if (searchMode === "barcode") {
        selectedUnit = rows.find(
          (row) => String(row.barcode || "").trim() === search,
        );
      }

      // Name search or fallback
      if (!selectedUnit) {
        selectedUnit = rows[0];
      }

      const firstRow = selectedUnit;

      /* ------------------------------------------------------------------ */
      /* 7. Collect Suppliers                                               */
      /* ------------------------------------------------------------------ */

      const suppliersMap = new Map();

      for (const row of rows) {
        if (row.supplierno == null) continue;

        const supplierId = Number(row.supplierno);

        if (!suppliersMap.has(supplierId)) {
          suppliersMap.set(supplierId, {
            supplierId,
            supplierName: row.supplier_name,
          });
        }
      }

      /* ------------------------------------------------------------------ */
      /* 8. Collect Units and Prices                                        */
      /* ------------------------------------------------------------------ */

      const unitsMap = new Map();

      for (const row of rows) {
        const unitKey = `${row.unit}`;

        if (!unitsMap.has(unitKey)) {
          unitsMap.set(unitKey, {
            barcode: row.barcode,
            unit: row.unit,
            unitName: row.unit_name,
            prices: {
              costPrice: row.costprice,
              retailPrice: row.retailprice,
              oldCostPrice: row.old_costprice,
              oldRetailPrice: row.old_retailprice,
              suggestedPrice: row.suggested_price,
              wholePrice: row.wholeprice,
              wholeCostPrice: row.Whole_cost_price,
              discountValue: row.discountvalue,
            },
          });
        }
      }

      /* ------------------------------------------------------------------ */
      /* 9. Response                                                        */
      /* ------------------------------------------------------------------ */

      return res.json({
        success: true,

        product: {
          barcode: firstRow.barcode,
          itemean: firstRow.itemean,
          name: firstRow.product_name,
          unit: firstRow.unit,
          unitName: firstRow.unit_name,

          prices: {
            costPrice: firstRow.costprice,
            retailPrice: firstRow.retailprice,
            oldCostPrice: firstRow.old_costprice,
            oldRetailPrice: firstRow.old_retailprice,
            suggestedPrice: firstRow.suggested_price,
            wholePrice: firstRow.wholeprice,
            wholeCostPrice: firstRow.Whole_cost_price,
            discountValue: firstRow.discountvalue,
          },

          units: [...unitsMap.values()],
          suppliers: [...suppliersMap.values()],
          scales: scalesResult.recordset,
        },
      });
    } catch (error) {
      console.error("Daily exchange product lookup error:", error);

      return res.status(500).json({
        success: false,
        message: "حدث خطأ أثناء البحث عن المنتج",
        error:
          process.env.NODE_ENV !== "production" ? error.message : undefined,
      });
    }
  }

  /* ====================================================================== */
  /* ADD PRODUCT TO DAILY EXCHANGE                                          */
  /* ====================================================================== */

  static async addProduct(req, res) {
    let transaction;
    let transactionStarted = false;

    try {
      const pool = await retailPoolPromise;

      const exchangeId = Number(req.body.exchangeId);
      const product = req.body.product || {};

      const itemean = String(product.itemean || "").trim();
      const barcode = String(product.barcode || "").trim();
      const productName = String(product.name || "").trim();
      const unitName = String(product.unitName || "").trim();

      const requestedType = String(product.type || "")
        .trim()
        .toLowerCase();

      const exchangeType =
        requestedType === "baladi"
          ? "BALADI"
          : requestedType === "white"
            ? "WHITE"
            : null;

      const rawSuppliers = Array.isArray(product.suppliers)
        ? product.suppliers
        : [];

      /* Validation */

      if (!Number.isSafeInteger(exchangeId) || exchangeId <= 0) {
        return res.status(400).json({
          success: false,
          message: "رقم البورصة غير صحيح",
        });
      }

      if (!itemean || itemean.length > 13) {
        return res.status(400).json({
          success: false,
          message: "كود المنتج itemean غير صحيح",
        });
      }

      if (!productName || productName.length > 250) {
        return res.status(400).json({
          success: false,
          message: "اسم المنتج غير صحيح",
        });
      }

      if (!unitName || unitName.length > 20) {
        return res.status(400).json({
          success: false,
          message: "وحدة المنتج غير صحيحة أو تتجاوز 20 حرفًا",
        });
      }

      if (barcode.length > 50) {
        return res.status(400).json({
          success: false,
          message: "الباركود لا يمكن أن يتجاوز 50 حرفًا",
        });
      }

      if (!exchangeType) {
        return res.status(400).json({
          success: false,
          message: "نوع الدواجن يجب أن يكون white أو baladi",
        });
      }

      const supplierIds = [
        ...new Set(
          rawSuppliers.map((supplier) => {
            const value =
              typeof supplier === "object"
                ? (supplier.supplierId ??
                  supplier.supplier_id ??
                  supplier.id ??
                  supplier.code)
                : supplier;

            const id = Number(value);

            return Number.isSafeInteger(id) && id > 0 ? id : NaN;
          }),
        ),
      ];

      if (supplierIds.some((id) => !Number.isSafeInteger(id))) {
        return res.status(400).json({
          success: false,
          message: "يوجد رقم مورد غير صحيح",
        });
      }

      /* Validate suppliers */

      let suppliers = [];

      if (supplierIds.length) {
        const supplierRequest = pool.request();

        const supplierParameters = supplierIds.map((id, index) => {
          const parameterName = `supplier${index}`;

          supplierRequest.input(parameterName, sql.Int, id);

          return `@${parameterName}`;
        });

        const suppliersResult = await supplierRequest.query(`
          SELECT
            supplierno AS SupplierId,
            a_name AS SupplierName
          FROM dbo.sys_supplier
          WHERE status = 1
            AND supplierno IN (${supplierParameters.join(", ")});
        `);

        suppliers = suppliersResult.recordset;

        const foundIds = new Set(
          suppliers.map((row) => Number(row.SupplierId)),
        );

        const invalidIds = supplierIds.filter((id) => !foundIds.has(id));

        if (invalidIds.length) {
          return res.status(400).json({
            success: false,
            message: "يوجد مورد غير موجود أو غير نشط",
            invalidSupplierIds: invalidIds,
          });
        }
      }

      /* Transaction */

      transaction = new sql.Transaction(pool);

      await transaction.begin();
      transactionStarted = true;

      /* 1. Check exchange */

      const exchangeRequest = new sql.Request(transaction);

      exchangeRequest.input("exchangeId", sql.BigInt, exchangeId);

      const exchangeResult = await exchangeRequest.query(`
        SELECT Id
        FROM dbo.DailyExchanges WITH (UPDLOCK, HOLDLOCK)
        WHERE Id = @exchangeId;
      `);

      if (!exchangeResult.recordset.length) {
        await transaction.rollback();
        transactionStarted = false;

        return res.status(404).json({
          success: false,
          message: "البورصة اليومية غير موجودة",
        });
      }

      /* 2. Find or create product */

      const productRequest = new sql.Request(transaction);

      productRequest.input("itemean", sql.Char(13), itemean);
      productRequest.input("barcode", sql.VarChar(50), barcode || null);
      productRequest.input("productName", sql.NVarChar(250), productName);
      productRequest.input("unitName", sql.VarChar(20), unitName);

      const productResult = await productRequest.query(`
        DECLARE @ProductId BIGINT;

        SELECT @ProductId = Id
        FROM dbo.CostProducts WITH (UPDLOCK, HOLDLOCK)
        WHERE Itemean = @itemean;

        IF @ProductId IS NULL
        BEGIN
          INSERT INTO dbo.CostProducts
          (
            Itemean,
            Barcode,
            ProductName,
            ProductCategory,
            BaseUnit
          )
          VALUES
          (
            @itemean,
            @barcode,
            @productName,
            'POULTRY',
            @unitName
          );

          SET @ProductId = SCOPE_IDENTITY();
        END;

        SELECT
          Id,
          Itemean,
          Barcode,
          ProductName,
          ProductCategory,
          BaseUnit,
          IsActive
        FROM dbo.CostProducts
        WHERE Id = @ProductId;
      `);

      const dbProduct = productResult.recordset[0];

      if (!dbProduct) {
        throw new Error("تعذر إنشاء أو استرجاع المنتج");
      }

      if (dbProduct.ProductCategory !== "POULTRY") {
        await transaction.rollback();
        transactionStarted = false;

        return res.status(409).json({
          success: false,
          message: "المنتج مسجل بالفعل بتصنيف مختلف عن الدواجن",
        });
      }

      if (!dbProduct.IsActive) {
        await transaction.rollback();
        transactionStarted = false;

        return res.status(409).json({
          success: false,
          message: "المنتج غير نشط في نظام التكاليف",
        });
      }

      const productId = Number(dbProduct.Id);

      /* 3. Prevent duplicate product */

      const duplicateRequest = new sql.Request(transaction);

      duplicateRequest.input("exchangeId", sql.BigInt, exchangeId);
      duplicateRequest.input("productId", sql.BigInt, productId);

      const duplicateResult = await duplicateRequest.query(`
        SELECT Id
        FROM dbo.DailyExchangeProducts WITH (UPDLOCK, HOLDLOCK)
        WHERE ExchangeId = @exchangeId
          AND ProductId = @productId;
      `);

      if (duplicateResult.recordset.length) {
        await transaction.rollback();
        transactionStarted = false;

        return res.status(409).json({
          success: false,
          message: "المنتج مضاف بالفعل إلى هذه البورصة",
        });
      }

      /* 4. Add product to exchange */

      const linkRequest = new sql.Request(transaction);

      linkRequest.input("exchangeId", sql.BigInt, exchangeId);
      linkRequest.input("productId", sql.BigInt, productId);
      linkRequest.input("exchangeType", sql.VarChar(10), exchangeType);

      const linkResult = await linkRequest.query(`
        INSERT INTO dbo.DailyExchangeProducts
        (
          ExchangeId,
          ProductId,
          ExchangeType
        )
        OUTPUT INSERTED.Id
        VALUES
        (
          @exchangeId,
          @productId,
          @exchangeType
        );
      `);

      const exchangeProductId = Number(linkResult.recordset[0].Id);

      /* 5. Synchronize permanent product suppliers */

      const deactivateRequest = new sql.Request(transaction);

      deactivateRequest.input("productId", sql.BigInt, productId);

      if (supplierIds.length) {
        const supplierParameters = supplierIds.map(
          (_, index) => `@supplier${index}`,
        );

        supplierIds.forEach((id, index) => {
          deactivateRequest.input(`supplier${index}`, sql.Int, id);
        });

        await deactivateRequest.query(`
          UPDATE dbo.CostProductSuppliers
          SET IsActive = 0
          WHERE ProductId = @productId
            AND SupplierId NOT IN (${supplierParameters.join(", ")});
        `);
      } else {
        await deactivateRequest.query(`
          UPDATE dbo.CostProductSuppliers
          SET IsActive = 0
          WHERE ProductId = @productId;
        `);
      }

      for (const supplierId of supplierIds) {
        const supplierLinkRequest = new sql.Request(transaction);

        supplierLinkRequest.input("productId", sql.BigInt, productId);
        supplierLinkRequest.input("supplierId", sql.Int, supplierId);

        await supplierLinkRequest.query(`
          IF EXISTS (
            SELECT 1
            FROM dbo.CostProductSuppliers
            WHERE ProductId = @productId
              AND SupplierId = @supplierId
          )
          BEGIN
            UPDATE dbo.CostProductSuppliers
            SET IsActive = 1
            WHERE ProductId = @productId
              AND SupplierId = @supplierId;
          END
          ELSE
          BEGIN
            INSERT INTO dbo.CostProductSuppliers
            (
              ProductId,
              SupplierId,
              IsActive,
              IsPreferred
            )
            VALUES
            (
              @productId,
              @supplierId,
              1,
              0
            );
          END;
        `);
      }

      /* Commit */

      await transaction.commit();
      transactionStarted = false;

      /* Recalculate costs */

      let recalculation;

      try {
        recalculation = await recalculateExchangeCosts(exchangeId);
      } catch (recalculationError) {
        console.error("Add product recalculation failed:", recalculationError);

        return res.status(500).json({
          success: false,
          exchangeSaved: true,
          recalculationFailed: true,
          message: "تمت إضافة المنتج، لكن فشلت إعادة حساب التكاليف",
          error:
            process.env.NODE_ENV !== "production"
              ? recalculationError.message
              : undefined,
        });
      }

      /* Response */

      return res.status(201).json({
        success: true,
        message: "تمت إضافة المنتج إلى البورصة بنجاح",
        recalculation,

        product: {
          id: exchangeProductId,
          productId,

          barcode: dbProduct.Barcode ? String(dbProduct.Barcode).trim() : "",

          itemean: String(dbProduct.Itemean).trim(),
          name: dbProduct.ProductName,
          unit: dbProduct.BaseUnit,
          unitName: dbProduct.BaseUnit,

          type: exchangeType === "BALADI" ? "baladi" : "white",

          productCategory: dbProduct.ProductCategory,

          suppliers: suppliers.map((supplier) => ({
            supplierId: Number(supplier.SupplierId),
            supplierName: supplier.SupplierName,
          })),
        },
      });
    } catch (error) {
      if (transactionStarted && transaction) {
        try {
          await transaction.rollback();
        } catch (rollbackError) {
          console.error("Add product rollback error:", rollbackError.message);
        }
      }

      console.error("Add daily exchange product error:", error);

      if (error.number === 2627 || error.number === 2601) {
        return res.status(409).json({
          success: false,
          message: "المنتج أو ارتباطه بالبورصة مسجل بالفعل",
        });
      }

      return res.status(500).json({
        success: false,
        message: "حدث خطأ أثناء إضافة المنتج إلى البورصة",
        error:
          process.env.NODE_ENV !== "production" ? error.message : undefined,
      });
    }
  }

  /* ====================================================================== */
  /* UPDATE PRODUCT IN DAILY EXCHANGE                                       */
  /* ====================================================================== */

  static async updateProduct(req, res) {
    let transaction;
    let transactionStarted = false;

    try {
      const pool = await retailPoolPromise;

      const exchangeProductId = Number(req.params.id);
      const product = req.body.product || {};

      const requestedType = String(product.type || "")
        .trim()
        .toLowerCase();

      const exchangeType =
        requestedType === "white"
          ? "WHITE"
          : requestedType === "baladi"
            ? "BALADI"
            : null;

      const rawSuppliers = Array.isArray(product.suppliers)
        ? product.suppliers
        : [];

      /* Validation */

      if (!Number.isSafeInteger(exchangeProductId) || exchangeProductId <= 0) {
        return res.status(400).json({
          success: false,
          message: "رقم المنتج في البورصة غير صحيح",
        });
      }

      if (!exchangeType) {
        return res.status(400).json({
          success: false,
          message: "نوع الدواجن يجب أن يكون white أو baladi",
        });
      }

      const supplierIds = [
        ...new Set(
          rawSuppliers.map((supplier) => {
            const value =
              typeof supplier === "object"
                ? (supplier.supplierId ??
                  supplier.supplier_id ??
                  supplier.id ??
                  supplier.code)
                : supplier;

            const id = Number(value);

            return Number.isSafeInteger(id) && id > 0 ? id : NaN;
          }),
        ),
      ];

      if (supplierIds.some((id) => !Number.isSafeInteger(id))) {
        return res.status(400).json({
          success: false,
          message: "يوجد رقم مورد غير صحيح",
        });
      }

      /* Validate suppliers */

      let suppliers = [];

      if (supplierIds.length) {
        const supplierRequest = pool.request();

        const supplierParameters = supplierIds.map((id, index) => {
          const parameterName = `supplier${index}`;

          supplierRequest.input(parameterName, sql.Int, id);

          return `@${parameterName}`;
        });

        const suppliersResult = await supplierRequest.query(`
          SELECT
            supplierno AS SupplierId,
            a_name AS SupplierName
          FROM dbo.sys_supplier
          WHERE status = 1
            AND supplierno IN (${supplierParameters.join(", ")});
        `);

        suppliers = suppliersResult.recordset;

        const foundIds = new Set(
          suppliers.map((row) => Number(row.SupplierId)),
        );

        const invalidIds = supplierIds.filter((id) => !foundIds.has(id));

        if (invalidIds.length) {
          return res.status(400).json({
            success: false,
            message: "يوجد مورد غير موجود أو غير نشط",
            invalidSupplierIds: invalidIds,
          });
        }
      }

      /* Transaction */

      transaction = new sql.Transaction(pool);

      await transaction.begin();
      transactionStarted = true;

      /* 1. Get product linked to exchange */

      const linkRequest = new sql.Request(transaction);

      linkRequest.input("exchangeProductId", sql.BigInt, exchangeProductId);

      const linkResult = await linkRequest.query(`
        SELECT
          Id,
          ProductId,
          ExchangeId
        FROM dbo.DailyExchangeProducts WITH (UPDLOCK, HOLDLOCK)
        WHERE Id = @exchangeProductId;
      `);

      if (!linkResult.recordset.length) {
        await transaction.rollback();
        transactionStarted = false;

        return res.status(404).json({
          success: false,
          message: "المنتج غير موجود في البورصة",
        });
      }

      const productId = Number(linkResult.recordset[0].ProductId);

      const exchangeId = Number(linkResult.recordset[0].ExchangeId);

      /* 2. Update exchange type */

      const updateRequest = new sql.Request(transaction);

      updateRequest.input("exchangeProductId", sql.BigInt, exchangeProductId);
      updateRequest.input("exchangeType", sql.VarChar(10), exchangeType);

      await updateRequest.query(`
        UPDATE dbo.DailyExchangeProducts
        SET ExchangeType = @exchangeType
        WHERE Id = @exchangeProductId;
      `);

      /* 3. Deactivate suppliers not selected */

      const deactivateRequest = new sql.Request(transaction);

      deactivateRequest.input("productId", sql.BigInt, productId);

      if (supplierIds.length) {
        const supplierParameters = supplierIds.map(
          (_, index) => `@supplier${index}`,
        );

        supplierIds.forEach((id, index) => {
          deactivateRequest.input(`supplier${index}`, sql.Int, id);
        });

        await deactivateRequest.query(`
          UPDATE dbo.CostProductSuppliers
          SET IsActive = 0
          WHERE ProductId = @productId
            AND SupplierId NOT IN (${supplierParameters.join(", ")});
        `);
      } else {
        await deactivateRequest.query(`
          UPDATE dbo.CostProductSuppliers
          SET IsActive = 0
          WHERE ProductId = @productId;
        `);
      }

      /* 4. Insert or reactivate selected suppliers */

      for (const supplierId of supplierIds) {
        const supplierLinkRequest = new sql.Request(transaction);

        supplierLinkRequest.input("productId", sql.BigInt, productId);
        supplierLinkRequest.input("supplierId", sql.Int, supplierId);

        await supplierLinkRequest.query(`
          IF EXISTS (
            SELECT 1
            FROM dbo.CostProductSuppliers
            WHERE ProductId = @productId
              AND SupplierId = @supplierId
          )
          BEGIN
            UPDATE dbo.CostProductSuppliers
            SET IsActive = 1
            WHERE ProductId = @productId
              AND SupplierId = @supplierId;
          END
          ELSE
          BEGIN
            INSERT INTO dbo.CostProductSuppliers
            (
              ProductId,
              SupplierId,
              IsActive,
              IsPreferred
            )
            VALUES
            (
              @productId,
              @supplierId,
              1,
              0
            );
          END;
        `);
      }

      /* 5. Get updated product */

      const resultRequest = new sql.Request(transaction);

      resultRequest.input("exchangeProductId", sql.BigInt, exchangeProductId);

      const result = await resultRequest.query(`
        SELECT
          dep.Id AS ExchangeProductId,
          dep.ProductId,
          dep.ExchangeType,
          cp.Barcode,
          cp.Itemean,
          cp.ProductName,
          cp.BaseUnit,
          cp.ProductCategory
        FROM dbo.DailyExchangeProducts dep
        INNER JOIN dbo.CostProducts cp
          ON cp.Id = dep.ProductId
        WHERE dep.Id = @exchangeProductId;
      `);

      const row = result.recordset?.[0];

      if (!row) {
        throw new Error("تعذر استرجاع المنتج بعد التعديل");
      }

      /* Commit */

      await transaction.commit();
      transactionStarted = false;

      /* Recalculate */

      let recalculation;

      try {
        recalculation = await recalculateExchangeCosts(exchangeId);
      } catch (recalculationError) {
        console.error(
          "Update product recalculation failed:",
          recalculationError,
        );

        return res.status(500).json({
          success: false,
          exchangeSaved: true,
          recalculationFailed: true,
          message: "تم تعديل المنتج والموردين، لكن فشلت إعادة حساب التكاليف",
          error:
            process.env.NODE_ENV !== "production"
              ? recalculationError.message
              : undefined,
        });
      }

      return res.json({
        success: true,
        message: "تم تعديل المنتج والموردين بنجاح",
        recalculation,

        product: {
          id: Number(row.ExchangeProductId),
          productId: Number(row.ProductId),
          barcode: String(row.Barcode || "").trim(),
          itemean: String(row.Itemean || "").trim(),
          name: row.ProductName,
          unit: row.BaseUnit,
          unitName: row.BaseUnit,

          type: row.ExchangeType === "BALADI" ? "baladi" : "white",

          productCategory: row.ProductCategory,

          suppliers: suppliers.map((supplier) => ({
            supplierId: Number(supplier.SupplierId),
            supplierName: supplier.SupplierName,
          })),
        },
      });
    } catch (error) {
      if (transactionStarted && transaction) {
        try {
          await transaction.rollback();
        } catch (rollbackError) {
          console.error(
            "Update product rollback error:",
            rollbackError.message,
          );
        }
      }

      console.error("Update daily exchange product error:", error);

      return res.status(500).json({
        success: false,
        message: "حدث خطأ أثناء تعديل المنتج في البورصة",
        error:
          process.env.NODE_ENV !== "production" ? error.message : undefined,
      });
    }
  }

  /* ====================================================================== */
  /* DELETE PRODUCT FROM DAILY EXCHANGE                                     */
  /* ====================================================================== */

  static async deleteProduct(req, res) {
    let transaction;
    let transactionStarted = false;

    try {
      const productId = Number(req.params.id);

      if (!Number.isSafeInteger(productId) || productId <= 0) {
        return res.status(400).json({
          success: false,
          message: "معرّف المنتج غير صحيح.",
        });
      }

      const pool = await retailPoolPromise;

      transaction = new sql.Transaction(pool);

      await transaction.begin();
      transactionStarted = true;

      const request = new sql.Request(transaction);

      request.input("id", sql.BigInt, productId);

      /* 1. Get ExchangeId Before Delete */

      const exchangeResult = await request.query(`
        SELECT TOP (1)
          ExchangeId
        FROM dbo.DailyExchangeProducts WITH (UPDLOCK, HOLDLOCK)
        WHERE Id = @id;
      `);

      if (!exchangeResult.recordset.length) {
        await transaction.rollback();
        transactionStarted = false;

        return res.status(404).json({
          success: false,
          message: "المنتج غير موجود في هذه البورصة.",
        });
      }

      const exchangeId = Number(exchangeResult.recordset[0].ExchangeId);

      if (!Number.isSafeInteger(exchangeId) || exchangeId <= 0) {
        throw new Error("تعذر تحديد رقم البورصة المرتبط بالمنتج");
      }

      /* 2. Delete Product From Exchange */

      const deleteResult = await request.query(`
        DELETE FROM dbo.DailyExchangeProducts
        WHERE Id = @id;

        SELECT @@ROWCOUNT AS DeletedCount;
      `);

      const deletedCount = deleteResult.recordsets?.[0]?.[0]?.DeletedCount ?? 0;

      if (deletedCount === 0) {
        await transaction.rollback();
        transactionStarted = false;

        return res.status(404).json({
          success: false,
          message: "المنتج غير موجود في هذه البورصة.",
        });
      }

      /* 3. Commit Delete */

      await transaction.commit();
      transactionStarted = false;

      /* 4. Recalculate Costs */

      let recalculation;

      try {
        recalculation = await recalculateExchangeCosts(exchangeId);
      } catch (recalculationError) {
        console.error(
          "Delete product recalculation failed:",
          recalculationError,
        );

        return res.status(500).json({
          success: false,
          productDeleted: true,
          recalculationFailed: true,
          message:
            "تم حذف المنتج من البورصة بالفعل، لكن فشلت إعادة حساب التكاليف",
          error:
            process.env.NODE_ENV !== "production"
              ? recalculationError.message
              : undefined,
        });
      }

      return res.status(200).json({
        success: true,
        productDeleted: true,
        message: "تم حذف المنتج من البورصة وإعادة حساب التكاليف بنجاح.",
        recalculation,
      });
    } catch (error) {
      if (transactionStarted && transaction) {
        try {
          await transaction.rollback();
        } catch (rollbackError) {
          console.error(
            "Delete product rollback error:",
            rollbackError.message,
          );
        }
      }

      console.error("Delete Daily Exchange Product Error:", error);

      return res.status(500).json({
        success: false,
        message: "حدث خطأ أثناء حذف المنتج.",
        error:
          process.env.NODE_ENV !== "production" ? error.message : undefined,
      });
    }
  }
}

export default DailyExchangeController;
