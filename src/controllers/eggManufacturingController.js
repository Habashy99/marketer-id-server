
import {
  retailPoolPromise,
  sql,
} from "../config/db.js";

const text = (v) => String(v ?? "").trim();

const number = (v, fallback = 0) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
};

const dateOnly = (v) => {
  const s = text(v);
  return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : null;
};

const sendError = (res, error, message) => {
  console.error(message, error);
  return res.status(500).json({
    success: false,
    message: error?.message || message,
  });
};

const userId = (req) => {
  const id = Number(
    req.user?.id ?? req.user?.userId ?? req.user?.user_id,
  );

  return Number.isInteger(id) && id > 0 ? id : null;
};

// البحث في Retail بالباركود أو Itemean.
const findRetailProduct = async (searchValue) => {
  const search = text(searchValue);
  if (!search) return null;

  const retail = await retailPoolPromise;

  const result = await retail
    .request()
    .input("search", sql.NVarChar(100), search)
    .query(`
      SELECT TOP (1)
        LTRIM(RTRIM(iu.barcode)) AS barcode,
        LTRIM(RTRIM(iu.itemean)) AS itemean,
        i.a_name AS name,
        iu.costprice AS purchasePrice,
        iu.unit,
        u.a_name AS unitName,
        iu.peices AS pieces,
        iu.Itempackage_Count AS packageCount,
        iu.weight
      FROM dbo.sys_item_units iu
      INNER JOIN dbo.sys_item i
        ON i.itemean = iu.itemean
      LEFT JOIN dbo.sys_unit u
        ON u.unit = iu.unit
      WHERE LTRIM(RTRIM(iu.barcode)) = @search
         OR LTRIM(RTRIM(iu.itemean)) = @search
      ORDER BY CASE
        WHEN LTRIM(RTRIM(iu.barcode)) = @search THEN 0
        ELSE 1
      END;
    `);

  if (!result.recordset.length) return null;

  const row = result.recordset[0];

  return {
    barcode: text(row.barcode),
    itemean: text(row.itemean),
    name: text(row.name),
    purchasePrice:
      row.purchasePrice == null
        ? null
        : Number(row.purchasePrice),
    purchaseUnit: row.unitName || "وحدة",
    unit: row.unit,
    pieces: row.pieces == null ? null : Number(row.pieces),
    packageCount:
      row.packageCount == null
        ? null
        : Number(row.packageCount),
    weight: row.weight == null ? null : Number(row.weight),
    priceSource: "sys_item_units.costprice",
  };
};

const parseRecipeNotes = (value) => {
  if (!value) return {};

  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    // دعم الوصفات القديمة التي كانت تحفظ نص EGG_MANUFACTURING.
    return {};
  }
};

class EggManufacturingController {
  // البحث عن عبوة البيض الأساسية في Retail.
  static async getEggProduct(req, res) {
    try {
      const product = await findRetailProduct(req.params.barcode);

      if (!product) {
        return res.status(404).json({
          success: false,
          message:
            "لم يتم العثور على المنتج في قاعدة بيانات Retail",
        });
      }

      return res.json({
        success: true,
        product,
      });
    } catch (error) {
      return sendError(
        res,
        error,
        "تعذر البحث عن عبوة البيض",
      );
    }
  }

  // البحث عن المنتج الناتج من التصنيع في Retail بالباركود.
  static async getManufacturedProduct(req, res) {
    try {
      const product = await findRetailProduct(req.params.barcode);

      if (!product) {
        return res.status(404).json({
          success: false,
          message:
            "لم يتم العثور على المنتج في قاعدة بيانات Retail",
        });
      }

      return res.json({
        success: true,
        product: {
          barcode: product.barcode,
          itemean: product.itemean,
          name: product.name,
        },
      });
    } catch (error) {
      return sendError(
        res,
        error,
        "تعذر البحث عن المنتج المصنع",
      );
    }
  }

  // تحميل منتجات تصنيع البيض المحفوظة.
  static async listProducts(req, res) {
    try {
      const db = await retailPoolPromise;

      const result = await db.request().query(`
        SELECT
          cp.Id AS id,
          cp.ProductName AS name,
          cp.Barcode AS barcode,
          cp.Itemean AS itemean,
          cp.CreatedAt AS createdAt,
          r.Id AS recipeId,
          r.EffectiveDate AS costDate,
          r.OutputQuantity AS outputQuantity,
          r.Notes AS recipeNotes,
          h.TotalCost AS totalCost,
          h.UnitCost AS unitCost
        FROM dbo.CostProducts cp
        OUTER APPLY (
          SELECT TOP (1) *
          FROM dbo.ProductRecipes r
          WHERE r.ProductId = cp.Id
            AND r.IsActive = 1
          ORDER BY r.VersionNumber DESC, r.Id DESC
        ) r
        OUTER APPLY (
          SELECT TOP (1) *
          FROM dbo.ProductCostHistory h
          WHERE h.ProductId = cp.Id
            AND h.RecipeId = r.Id
          ORDER BY h.CreatedAt DESC, h.Id DESC
        ) h
        WHERE cp.ProductCategory = 'EGG_MANUFACTURED'
          AND cp.IsActive = 1
          AND r.Id IS NOT NULL
        ORDER BY cp.UpdatedAt DESC, cp.CreatedAt DESC;
      `);

      const products = [];

      for (const row of result.recordset) {
        const ingredientsResult = await db
          .request()
          .input("recipeId", sql.BigInt, row.recipeId)
          .query(`
            SELECT
              ri.Id AS id,
              ri.Quantity AS eggsUsed,
              ri.Notes,
              cp.Id AS componentProductId,
              cp.Barcode AS eggBarcode,
              cp.Itemean AS eggItemean,
              cp.ProductName AS eggProductName
            FROM dbo.ProductRecipeItems ri
            INNER JOIN dbo.CostProducts cp
              ON cp.Id = ri.ComponentProductId
            WHERE ri.RecipeId = @recipeId
            ORDER BY ri.SortOrder, ri.Id;
          `);

        const ingredients = ingredientsResult.recordset.map(
          (item) => {
            const meta = parseRecipeNotes(item.Notes);

            return {
              id: Number(item.id),
              componentProductId: Number(
                item.componentProductId,
              ),
              eggBarcode: text(item.eggBarcode),
              eggItemean: text(item.eggItemean),
              eggProductName: text(item.eggProductName),
              eggsInPackage: number(meta.eggsInPackage),
              eggsUsed: number(item.eggsUsed),
              packagePrice: number(meta.packagePrice),
              costPerEgg: number(meta.costPerEgg),
              totalCost: number(meta.totalCost),
            };
          },
        );

        const recipeMeta = parseRecipeNotes(row.recipeNotes);
        const packagingAmount = number(
          recipeMeta.packagingAmount,
        );

        products.push({
          id: Number(row.id),
          name: text(row.name),
          barcode: text(row.barcode),
          itemean: text(row.itemean),
          costDate: row.costDate
            ? new Date(row.costDate).toISOString().slice(0, 10)
            : "",
          outputQuantity: number(row.outputQuantity),
          packagingAmount,
          ingredientsCost: ingredients.reduce(
            (sum, item) => sum + number(item.totalCost),
            0,
          ),
          totalCost: number(row.totalCost),
          unitCost: number(row.unitCost),
          ingredients,
        });
      }

      return res.json({
        success: true,
        products,
      });
    } catch (error) {
      return sendError(
        res,
        error,
        "تعذر تحميل منتجات تصنيع البيض",
      );
    }
  }

  // حفظ منتج تصنيع جديد.
  static async saveProduct(req, res) {
    return EggManufacturingController.persistProduct(
      req,
      res,
      false,
    );
  }

  // تحديث تكلفة وصفة منتج موجود.
  static async updateProduct(req, res) {
    return EggManufacturingController.persistProduct(
      req,
      res,
      true,
    );
  }

  // تنفيذ الحفظ والتحديث.
  static async persistProduct(req, res, isUpdate) {
    const body = req.body || {};

    const name = text(body.name);
    const barcode = text(body.barcode);
    const itemean = text(body.itemean);
    const costDate = dateOnly(body.costDate);
    const outputQuantity = number(body.outputQuantity);
    const packagingAmount = number(body.packagingAmount);

    const ingredients = Array.isArray(body.ingredients)
      ? body.ingredients
      : [];

    if (
      !name ||
      !barcode ||
      !costDate ||
      outputQuantity <= 0 ||
      packagingAmount < 0 ||
      !ingredients.length
    ) {
      return res.status(400).json({
        success: false,
        message:
          "باركود واسم المنتج وتاريخ التكلفة وكمية الإنتاج ومبلغ تعبئة صحيح ومكوّن بيض واحد على الأقل مطلوبة",
      });
    }

    for (const item of ingredients) {
      if (
        !text(item.eggBarcode) ||
        number(item.eggsInPackage) <= 0 ||
        number(item.eggsUsed) <= 0 ||
        number(item.eggsUsed) > number(item.eggsInPackage) ||
        number(item.packagePrice) < 0
      ) {
        return res.status(400).json({
          success: false,
          message:
            "بيانات مكوّن البيض غير مكتملة أو غير صحيحة",
        });
      }
    }

    const db = await retailPoolPromise;
    const transaction = new sql.Transaction(db);

    try {
      await transaction.begin();

      const request = () => new sql.Request(transaction);

      let productId = isUpdate
        ? Number(req.params.id)
        : 0;

      if (isUpdate) {
        if (
          !Number.isInteger(productId) ||
          productId <= 0
        ) {
          throw new Error("رقم المنتج غير صحيح");
        }

        const existing = await request()
          .input("id", sql.BigInt, productId)
          .query(`
            SELECT Id
            FROM dbo.CostProducts
            WHERE Id = @id
              AND ProductCategory = 'EGG_MANUFACTURED'
              AND IsActive = 1;
          `);

        if (!existing.recordset.length) {
          throw new Error("منتج تصنيع البيض غير موجود");
        }

        await request()
          .input("id", sql.BigInt, productId)
          .input("name", sql.NVarChar(250), name)
          .input("barcode", sql.VarChar(100), barcode)
          .input("itemean", sql.VarChar(100), itemean || null)
          .query(`
            UPDATE dbo.CostProducts
            SET
              ProductName = @name,
              Barcode = @barcode,
              Itemean = @itemean,
              ProductCode = @itemean,
              UpdatedAt = SYSDATETIME()
            WHERE Id = @id
              AND ProductCategory = 'EGG_MANUFACTURED';
          `);

        await request()
          .input("productId", sql.BigInt, productId)
          .query(`
            UPDATE dbo.ProductRecipes
            SET IsActive = 0
            WHERE ProductId = @productId
              AND IsActive = 1;
          `);
      } else {
        const inserted = await request()
          .input("name", sql.NVarChar(250), name)
          .input("barcode", sql.VarChar(100), barcode)
          .input("itemean", sql.VarChar(100), itemean || null)
          .query(`
            INSERT INTO dbo.CostProducts
              (ProductCode, Itemean, Barcode, ProductName,
               ProductCategory, BaseUnit, IsActive)
            OUTPUT INSERTED.Id
            VALUES (
              @itemean, @itemean, @barcode, @name,
              'EGG_MANUFACTURED', 'UNIT', 1
            );
          `);

        productId = Number(inserted.recordset[0].Id);
      }

      // ربط كل مكوّن بمنتج البيض المسجل في CostProducts.
      const resolved = [];

      for (const item of ingredients) {
        const found = await request()
          .input(
            "barcode",
            sql.VarChar(100),
            text(item.eggBarcode),
          )
          .query(`
            SELECT TOP (1)
              Id,
              ProductName,
              Barcode,
              Itemean
            FROM dbo.CostProducts
            WHERE IsActive = 1
              AND ProductCategory = 'EGG'
              AND LTRIM(RTRIM(Barcode)) = @barcode
            ORDER BY Id;
          `);

        if (!found.recordset.length) {
          throw new Error(
            `باركود البيض ${text(item.eggBarcode)} غير مربوط بمنتجات EGG في قاعدة بيانات الإدارة`,
          );
        }

        const eggsInPackage = number(item.eggsInPackage);
        const eggsUsed = number(item.eggsUsed);
        const packagePrice = number(item.packagePrice);

        const costPerEgg = packagePrice / eggsInPackage;
        const totalIngredientCost = costPerEgg * eggsUsed;

        resolved.push({
          ...item,
          componentProductId: Number(
            found.recordset[0].Id,
          ),
          componentName: found.recordset[0].ProductName,
          eggsInPackage,
          eggsUsed,
          packagePrice,
          costPerEgg,
          totalCost: totalIngredientCost,
        });
      }

      const ingredientsCost = resolved.reduce(
        (sum, item) => sum + item.totalCost,
        0,
      );

      // مبلغ التعبئة يضاف مرة واحدة إلى إجمالي تكلفة الوصفة.
      const totalCost = ingredientsCost + packagingAmount;
      const unitCost = totalCost / outputQuantity;

      const versionResult = await request()
        .input("productId", sql.BigInt, productId)
        .query(`
          SELECT ISNULL(MAX(VersionNumber), 0) + 1 AS nextVersion
          FROM dbo.ProductRecipes
          WHERE ProductId = @productId;
        `);

      const version = Number(
        versionResult.recordset[0].nextVersion,
      );

      const recipeNotes = JSON.stringify({
        kind: "EGG_MANUFACTURING",
        packagingAmount,
        ingredientsCost,
      });

      const recipeResult = await request()
        .input("productId", sql.BigInt, productId)
        .input("version", sql.Int, version)
        .input(
          "effectiveDate",
          sql.Date,
          new Date(`${costDate}T00:00:00`),
        )
        .input(
          "outputQuantity",
          sql.Decimal(18, 3),
          outputQuantity,
        )
        .input("createdBy", sql.Int, userId(req))
        .input("notes", sql.NVarChar(500), recipeNotes)
        .query(`
          INSERT INTO dbo.ProductRecipes
            (ProductId, VersionNumber, EffectiveDate, OutputQuantity,
             OutputUnit, IsActive, Notes, CreatedBy)
          OUTPUT INSERTED.Id
          VALUES (
            @productId, @version, @effectiveDate, @outputQuantity,
            'UNIT', 1, @notes, @createdBy
          );
        `);

      const recipeId = Number(recipeResult.recordset[0].Id);
      const snapshots = [];

      for (
        let index = 0;
        index < resolved.length;
        index += 1
      ) {
        const item = resolved[index];

        const meta = {
          kind: "EGG",
          eggsInPackage: item.eggsInPackage,
          eggsUsed: item.eggsUsed,
          packagePrice: item.packagePrice,
          costPerEgg: item.costPerEgg,
          totalCost: item.totalCost,
          sourceBarcode: text(item.eggBarcode),
        };

        await request()
          .input("recipeId", sql.BigInt, recipeId)
          .input(
            "componentId",
            sql.BigInt,
            item.componentProductId,
          )
          .input(
            "quantity",
            sql.Decimal(18, 6),
            item.eggsUsed,
          )
          .input("sortOrder", sql.Int, index)
          .input("notes", sql.NVarChar(500), JSON.stringify(meta))
          .query(`
            INSERT INTO dbo.ProductRecipeItems
              (RecipeId, ComponentProductId, Quantity, Unit,
               SupplierId, SortOrder, Notes)
            VALUES (
              @recipeId, @componentId, @quantity, N'بيضة',
              NULL, @sortOrder, @notes
            );
          `);

        snapshots.push(item);
      }

      const history = await request()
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
          "effectiveDate",
          sql.Date,
          new Date(`${costDate}T00:00:00`),
        )
        .input("createdBy", sql.Int, userId(req))
        .query(`
          INSERT INTO dbo.ProductCostHistory
            (ProductId, RecipeId, TotalCost, OutputQuantity, UnitCost,
             ProfitMargin, SellingPrice, EffectiveDate, ChangeReason, CreatedBy)
          OUTPUT INSERTED.Id
          VALUES (
            @productId, @recipeId, @totalCost, @outputQuantity, @unitCost,
            0, @unitCost, @effectiveDate, 'RECIPE_CHANGED', @createdBy
          );
        `);

      const historyId = Number(history.recordset[0].Id);

      for (const item of snapshots) {
        await request()
          .input("historyId", sql.BigInt, historyId)
          .input(
            "componentId",
            sql.BigInt,
            item.componentProductId,
          )
          .input(
            "quantity",
            sql.Decimal(18, 6),
            item.eggsUsed,
          )
          .input(
            "unitCost",
            sql.Decimal(18, 3),
            item.costPerEgg,
          )
          .input(
            "totalCost",
            sql.Decimal(18, 3),
            item.totalCost,
          )
          .query(`
            INSERT INTO dbo.ProductCostCalculationItems
              (ProductCostHistoryId, ComponentProductId, SupplierId,
               Quantity, Unit, ComponentUnitCost, TotalComponentCost)
            VALUES (
              @historyId, @componentId, NULL,
              @quantity, N'بيضة', @unitCost, @totalCost
            );
          `);
      }

      const current = await request()
        .input("productId", sql.BigInt, productId)
        .query(`
          SELECT TOP (1) Id
          FROM dbo.ProductCurrentCosts
          WHERE ProductId = @productId
          ORDER BY EffectiveDate DESC, Id DESC;
        `);

      if (current.recordset.length) {
        await request()
          .input(
            "id",
            sql.BigInt,
            Number(current.recordset[0].Id),
          )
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
            "effectiveDate",
            sql.Date,
            new Date(`${costDate}T00:00:00`),
          )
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
        await request()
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
            "effectiveDate",
            sql.Date,
            new Date(`${costDate}T00:00:00`),
          )
          .query(`
            INSERT INTO dbo.ProductCurrentCosts
              (ProductId, RecipeId, TotalCost, OutputQuantity, UnitCost,
               ProfitMargin, SellingPrice, EffectiveDate)
            VALUES (
              @productId, @recipeId, @totalCost, @outputQuantity, @unitCost,
              0, @unitCost, @effectiveDate
            );
          `);
      }

      await transaction.commit();

      return res.status(isUpdate ? 200 : 201).json({
        success: true,
        product: {
          id: productId,
          name,
          barcode,
          itemean,
          costDate,
          outputQuantity,
          packagingAmount,
          ingredientsCost,
          totalCost,
          unitCost,
          ingredients: resolved.map((item) => ({
            eggBarcode: text(item.eggBarcode),
            eggItemean: text(item.eggItemean),
            eggProductName: text(
              item.eggProductName || item.componentName,
            ),
            eggsInPackage: item.eggsInPackage,
            eggsUsed: item.eggsUsed,
            packagePrice: item.packagePrice,
            costPerEgg: item.costPerEgg,
            totalCost: item.totalCost,
          })),
        },
      });
    } catch (error) {
      try {
        await transaction.rollback();
      } catch (rollbackError) {
        console.error(
          "Egg manufacturing rollback failed",
          rollbackError,
        );
      }

      return sendError(
        res,
        error,
        "تعذر حفظ تكلفة تصنيع البيض",
      );
    }
  }

  // حذف منتج تصنيع البيض مع الاحتفاظ بالتاريخ.
  static async deleteProduct(req, res) {
    try {
      const db = await retailPoolPromise;
      const id = Number(req.params.id);

      if (!Number.isInteger(id) || id <= 0) {
        return res.status(400).json({
          success: false,
          message: "رقم المنتج غير صحيح",
        });
      }

      const result = await db
        .request()
        .input("id", sql.BigInt, id)
        .query(`
          UPDATE dbo.CostProducts
          SET
            IsActive = 0,
            UpdatedAt = SYSDATETIME()
          WHERE Id = @id
            AND ProductCategory = 'EGG_MANUFACTURED'
            AND IsActive = 1;
        `);

      if (!result.rowsAffected?.[0]) {
        return res.status(404).json({
          success: false,
          message: "منتج تصنيع البيض غير موجود",
        });
      }

      return res.json({
        success: true,
        message:
          "تم حذف المنتج من قائمة تصنيع البيض مع الاحتفاظ بالتاريخ",
      });
    } catch (error) {
      return sendError(
        res,
        error,
        "تعذر حذف منتج تصنيع البيض",
      );
    }
  }
}

export default EggManufacturingController;