
import { sql, retailPoolPromise } from "../config/db.js";
import { getSecuritySituationByNationalId } from "../helper/getSecuritySituationByNationalId.js";

/* -------------------------------------------------------------------------- */
/* Helpers                                                                    */
/* -------------------------------------------------------------------------- */

async function getRetailNames(coordinators) {
    if (!coordinators.length) return [];

    const retailPool = await retailPoolPromise;

    if (!retailPool) {
        throw new Error("Retail database unavailable.");
    }

    const supplierIds = [
        ...new Set(
            coordinators
                .map((item) => {
                    if (
                        item.mother_company === null ||
                        item.mother_company === undefined ||
                        String(item.mother_company).trim() === ""
                    ) {
                        return null;
                    }

                    return Number(item.mother_company);
                })
                .filter(
                    (id) =>
                        id !== null &&
                        Number.isSafeInteger(id) &&
                        id > 0
                )
        ),
    ];

    const branchIds = [
        ...new Set(
            coordinators
                .map((item) => Number(item.branch))
                .filter(
                    (id) =>
                        Number.isSafeInteger(id) &&
                        id > 0
                )
        ),
    ];

    const supplierMap = new Map();
    const branchMap = new Map();

    if (supplierIds.length) {
        const request = retailPool.request();

        const params = supplierIds.map((id, index) => {
            const key = `supplier${index}`;
            request.input(key, sql.Int, id);
            return `@${key}`;
        });

        const result = await request.query(`
            SELECT
                supplierno AS id,
                LTRIM(RTRIM(a_name)) AS name
            FROM dbo.sys_supplier
            WHERE supplierno IN (${params.join(",")});
        `);

        for (const item of result.recordset) {
            supplierMap.set(String(item.id), item.name);
        }
    }

    if (branchIds.length) {
        const request = retailPool.request();

        const params = branchIds.map((id, index) => {
            const key = `branch${index}`;
            request.input(key, sql.Int, id);
            return `@${key}`;
        });

        const result = await request.query(`
            SELECT
                branch AS id,
                LTRIM(RTRIM(a_name)) AS name
            FROM dbo.sys_branch
            WHERE branch IN (${params.join(",")});
        `);

        for (const item of result.recordset) {
            branchMap.set(String(item.id), item.name);
        }
    }

    return coordinators.map((item) => {
        const motherCompany =
            item.mother_company === null ||
            item.mother_company === undefined ||
            String(item.mother_company).trim() === ""
                ? null
                : String(item.mother_company).trim();

        return {
            ...item,

            mother_company_name:
                motherCompany === null
                    ? "-"
                    : supplierMap.get(motherCompany) ?? motherCompany,

            advertising_company:
                item.advertising_company ?? "-",

            advertising_company_name:
                item.advertising_company_name ?? "-",

            branch_name:
                branchMap.get(String(item.branch)) ??
                item.branch ??
                "-",
        };
    });
}

function isValidId(value) {
    return (
        /^\d+$/.test(String(value ?? "").trim()) &&
        Number.isSafeInteger(Number(value)) &&
        Number(value) > 0 &&
        Number(value) <= 2147483647
    );
}

function normalizeDate(value) {
    if (value === null || value === undefined || value === "") {
        return null;
    }

    if (value instanceof Date) {
        if (Number.isNaN(value.getTime())) return null;

        return value.toISOString().slice(0, 10);
    }

    const input = String(value).trim();

    // YYYY-MM-DD
    if (/^\d{4}-\d{2}-\d{2}$/.test(input)) {
        const parsed = new Date(`${input}T00:00:00.000Z`);

        if (
            !Number.isNaN(parsed.getTime()) &&
            parsed.toISOString().slice(0, 10) === input
        ) {
            return input;
        }

        return null;
    }

    // ISO date/time
    const parsed = new Date(input);

    if (Number.isNaN(parsed.getTime())) {
        return null;
    }

    return parsed.toISOString().slice(0, 10);
}

function isValidDate(value) {
    return normalizeDate(value) !== null;
}

function toDateString(value) {
    if (!value) return null;

    if (value instanceof Date) {
        return value.toISOString().slice(0, 10);
    }

    return String(value).slice(0, 10);
}

function normalizeOptionalText(value) {
    if (value === undefined || value === null) {
        return null;
    }

    const normalized = String(value).trim();

    return normalized === "" ? null : normalized;
}

function normalizeOptionalId(value) {
    if (
        value === undefined ||
        value === null ||
        value === "" ||
        value === "null" ||
        value === "undefined"
    ) {
        return null;
    }

    const normalized = String(value).trim();

    if (
        normalized === "" ||
        normalized === "null" ||
        normalized === "undefined"
    ) {
        return null;
    }

    if (!isValidId(normalized)) {
        return undefined;
    }

    return Number(normalized);
}

function normalizeRequiredText(value) {
    if (value === undefined || value === null) {
        return null;
    }

    const normalized = String(value).trim();

    return normalized === "" ? null : normalized;
}

/* -------------------------------------------------------------------------- */
/* Select Query                                                               */
/* -------------------------------------------------------------------------- */

const coordinatorSelectQuery = `
    SELECT
        tc.id,
        tc.name,
        tc.mother_company,
        tc.advertising_company_id,
        ac.name AS advertising_company_name,
        ac.name AS advertising_company,
        tc.national_id_number,
        tc.Security_Situation AS security_situation,
        tc.branch,
        tc.from_date,
        tc.to_date,
        tc.notes
    FROM dbo.temporary_coordinator AS tc
    LEFT JOIN dbo.advertising_companies AS ac
        ON ac.id = tc.advertising_company_id
        AND ac.isdeleted = 0
`;

/* -------------------------------------------------------------------------- */
/* Controller                                                                 */
/* -------------------------------------------------------------------------- */

const TemporaryCoordinatorController = {

    /* ---------------------------------------------------------------------- */
    /* CREATE                                                                 */
    /* ---------------------------------------------------------------------- */

    createTemporaryCoordinator: async (req, res) => {
        try {
            const {
                name,
                mother_company,
                advertising_company_id,
                national_id_number,
                branch,
                from_date,
                to_date,
                notes,
            } = req.body;

            // Required fields
            const normalizedName = normalizeRequiredText(name);
            const normalizedNationalId =
                normalizeRequiredText(national_id_number);
            const normalizedBranch = normalizeRequiredText(branch);

            const normalizedFromDate = normalizeDate(from_date);
            const normalizedToDate = normalizeDate(to_date);

            // Optional fields
            const normalizedMotherCompany =
                normalizeOptionalText(mother_company);

            const normalizedAdvertisingCompanyId =
                normalizeOptionalId(advertising_company_id);

            if (
                !normalizedName ||
                !normalizedNationalId ||
                !normalizedBranch ||
                !normalizedFromDate ||
                !normalizedToDate
            ) {
                return res.status(400).json({
                    message: "Please provide all required fields.",
                    requiredFields: [
                        "name",
                        "national_id_number",
                        "branch",
                        "from_date",
                        "to_date",
                    ],
                    receivedFields: {
                        name: Boolean(normalizedName),
                        national_id_number: Boolean(normalizedNationalId),
                        branch: Boolean(normalizedBranch),
                        from_date: Boolean(normalizedFromDate),
                        to_date: Boolean(normalizedToDate),
                    },
                });
            }

            if (normalizedAdvertisingCompanyId === undefined) {
                return res.status(400).json({
                    message: "Invalid advertising company ID.",
                });
            }

            if (normalizedFromDate > normalizedToDate) {
                return res.status(400).json({
                    message: "The end date cannot be before the start date.",
                });
            }

            if (
                normalizedMotherCompany !== null &&
                normalizedMotherCompany.length > 150
            ) {
                return res.status(400).json({
                    message: "Mother company cannot exceed 150 characters.",
                });
            }

            if (
                notes !== undefined &&
                notes !== null &&
                typeof notes !== "string"
            ) {
                return res.status(400).json({
                    message: "Invalid notes value.",
                });
            }

            const pool = await retailPoolPromise;

            if (!pool) {
                throw new Error("Database unavailable.");
            }

            const securitySituation =
                await getSecuritySituationByNationalId(
                    normalizedNationalId
                );

            const result = await pool
                .request()
                .input(
                    "name",
                    sql.NVarChar(150),
                    normalizedName
                )
                .input(
                    "mother_company",
                    sql.NVarChar(150),
                    normalizedMotherCompany
                )
                .input(
                    "advertising_company_id",
                    sql.Int,
                    normalizedAdvertisingCompanyId
                )
                .input(
                    "national_id_number",
                    sql.NVarChar(20),
                    normalizedNationalId
                )
                .input(
                    "security_situation",
                    sql.NVarChar(100),
                    securitySituation
                )
                .input(
                    "branch",
                    sql.NVarChar(150),
                    normalizedBranch
                )
                .input(
                    "from_date",
                    sql.Date,
                    normalizedFromDate
                )
                .input(
                    "to_date",
                    sql.Date,
                    normalizedToDate
                )
                .input(
                    "notes",
                    sql.NVarChar(sql.MAX),
                    normalizeOptionalText(notes)
                )
                .query(`
                    INSERT INTO dbo.temporary_coordinator (
                        name,
                        mother_company,
                        advertising_company_id,
                        national_id_number,
                        Security_Situation,
                        branch,
                        from_date,
                        to_date,
                        notes
                    )
                    OUTPUT INSERTED.id
                    VALUES (
                        @name,
                        @mother_company,
                        @advertising_company_id,
                        @national_id_number,
                        @security_situation,
                        @branch,
                        @from_date,
                        @to_date,
                        @notes
                    );
                `);

            const newId = result.recordset[0].id;

            const coordinatorResult = await pool
                .request()
                .input("id", sql.Int, newId)
                .query(`
                    ${coordinatorSelectQuery}
                    WHERE tc.id = @id
                      AND tc.isdeleted = 0;
                `);

            const coordinators = await getRetailNames(
                coordinatorResult.recordset
            );

            return res.status(201).json({
                message: "Temporary coordinator created successfully.",
                coordinator: coordinators[0],
            });

        } catch (error) {
            console.error("createTemporaryCoordinator:", error);

            if (error.number === 547) {
                return res.status(400).json({
                    message: "The selected advertising company does not exist.",
                });
            }

            return res.status(500).json({
                message: "Failed to create temporary coordinator.",
                error: error.message,
            });
        }
    },

    /* ---------------------------------------------------------------------- */
    /* GET ALL                                                                */
    /* ---------------------------------------------------------------------- */

    getAllTemporaryCoordinators: async (req, res) => {
        try {
            const pool = await retailPoolPromise;

            const result = await pool.request().query(`
                ${coordinatorSelectQuery}
                WHERE tc.isdeleted = 0
                ORDER BY tc.id DESC;
            `);

            const coordinators = await getRetailNames(
                result.recordset
            );

            return res.status(200).json({
                message: "Temporary coordinators retrieved successfully.",
                coordinators,
            });

        } catch (error) {
            console.error("getAllTemporaryCoordinators:", error);

            return res.status(500).json({
                message: "Failed to retrieve temporary coordinators.",
                error: error.message,
            });
        }
    },

    /* ---------------------------------------------------------------------- */
    /* GET BY ID                                                              */
    /* ---------------------------------------------------------------------- */

    getTemporaryCoordinatorById: async (req, res) => {
        try {
            const { id } = req.params;

            if (!isValidId(id)) {
                return res.status(400).json({
                    message: "Invalid temporary coordinator ID.",
                });
            }

            const pool = await retailPoolPromise;

            const result = await pool
                .request()
                .input("id", sql.Int, Number(id))
                .query(`
                    ${coordinatorSelectQuery}
                    WHERE tc.id = @id
                      AND tc.isdeleted = 0;
                `);

            if (!result.recordset.length) {
                return res.status(404).json({
                    message: "Temporary coordinator not found.",
                });
            }

            const coordinators = await getRetailNames(
                result.recordset
            );

            return res.status(200).json({
                message: "Temporary coordinator retrieved successfully.",
                coordinator: coordinators[0],
            });

        } catch (error) {
            console.error("getTemporaryCoordinatorById:", error);

            return res.status(500).json({
                message: "Failed to retrieve temporary coordinator.",
                error: error.message,
            });
        }
    },

    /* ---------------------------------------------------------------------- */
    /* UPDATE                                                                 */
    /* ---------------------------------------------------------------------- */

    updateTemporaryCoordinator: async (req, res) => {
        try {
            const { id } = req.params;

            if (!isValidId(id)) {
                return res.status(400).json({
                    message: "Invalid temporary coordinator ID.",
                });
            }

            const {
                name,
                mother_company,
                advertising_company_id,
                national_id_number,
                branch,
                from_date,
                to_date,
                notes,
            } = req.body;

            const pool = await retailPoolPromise;

            if (!pool) {
                throw new Error("Database unavailable.");
            }

            const request = pool.request();

            request.input("id", sql.Int, Number(id));

            const existingResult = await request.query(`
                SELECT *
                FROM dbo.temporary_coordinator
                WHERE id = @id
                  AND isdeleted = 0;
            `);

            if (!existingResult.recordset.length) {
                return res.status(404).json({
                    message: "Temporary coordinator not found.",
                });
            }

            const existing = existingResult.recordset[0];

            const fields = {
                name: {
                    value: name,
                    type: sql.NVarChar(150),
                },

                mother_company: {
                    value: mother_company,
                    type: sql.NVarChar(150),
                },

                advertising_company_id: {
                    value: advertising_company_id,
                    type: sql.Int,
                },

                national_id_number: {
                    value: national_id_number,
                    type: sql.NVarChar(20),
                },

                branch: {
                    value: branch,
                    type: sql.NVarChar(150),
                },

                from_date: {
                    value: from_date,
                    type: sql.Date,
                },

                to_date: {
                    value: to_date,
                    type: sql.Date,
                },

                notes: {
                    value: notes,
                    type: sql.NVarChar(sql.MAX),
                },
            };

            const updates = Object.entries(fields).filter(
                ([key]) =>
                    Object.prototype.hasOwnProperty.call(
                        req.body,
                        key
                    )
            );

            if (!updates.length) {
                return res.status(400).json({
                    message: "No fields provided for update.",
                });
            }

            // Required text fields cannot be empty when provided.
            for (const key of [
                "name",
                "national_id_number",
                "branch",
            ]) {
                if (
                    Object.prototype.hasOwnProperty.call(req.body, key)
                ) {
                    const normalized = normalizeRequiredText(
                        req.body[key]
                    );

                    if (!normalized) {
                        return res.status(400).json({
                            message: `${key} cannot be empty.`,
                        });
                    }

                    fields[key].value = normalized;
                }
            }

            // Optional mother company.
            let normalizedMotherCompany;

            if (
                Object.prototype.hasOwnProperty.call(
                    req.body,
                    "mother_company"
                )
            ) {
                normalizedMotherCompany =
                    normalizeOptionalText(mother_company);

                if (
                    normalizedMotherCompany !== null &&
                    normalizedMotherCompany.length > 150
                ) {
                    return res.status(400).json({
                        message: "Mother company cannot exceed 150 characters.",
                    });
                }
            }

            // Optional advertising company ID.
            let normalizedAdvertisingCompanyId;

            if (
                Object.prototype.hasOwnProperty.call(
                    req.body,
                    "advertising_company_id"
                )
            ) {
                normalizedAdvertisingCompanyId =
                    normalizeOptionalId(advertising_company_id);

                if (normalizedAdvertisingCompanyId === undefined) {
                    return res.status(400).json({
                        message: "Invalid advertising company ID.",
                    });
                }
            }

            // Optional notes.
            if (
                Object.prototype.hasOwnProperty.call(req.body, "notes") &&
                notes !== null &&
                notes !== undefined &&
                typeof notes !== "string"
            ) {
                return res.status(400).json({
                    message: "Invalid notes value.",
                });
            }

            // Validate and normalize dates.
            for (const key of ["from_date", "to_date"]) {
                if (
                    Object.prototype.hasOwnProperty.call(req.body, key)
                ) {
                    const normalizedDate = normalizeDate(req.body[key]);

                    if (!normalizedDate) {
                        return res.status(400).json({
                            message: `Invalid ${key}.`,
                        });
                    }

                    fields[key].value = normalizedDate;
                }
            }

            const finalFromDate =
                Object.hasOwn(req.body, "from_date")
                    ? fields.from_date.value
                    : toDateString(existing.from_date);

            const finalToDate =
                Object.hasOwn(req.body, "to_date")
                    ? fields.to_date.value
                    : toDateString(existing.to_date);

            if (finalFromDate > finalToDate) {
                return res.status(400).json({
                    message: "The end date cannot be before the start date.",
                });
            }

            // Re-check security only if the national ID changes.
            const nationalIdChanged =
                Object.hasOwn(req.body, "national_id_number") &&
                String(national_id_number).trim() !==
                    String(existing.national_id_number ?? "").trim();

            let securitySituation = null;

            if (nationalIdChanged) {
                securitySituation =
                    await getSecuritySituationByNationalId(
                        String(national_id_number).trim()
                    );
            }

            const setClauses = [];

            updates.forEach(([key, field], index) => {
                const parameterName = `value${index}`;

                let value = field.value;

                if (key === "mother_company") {
                    value = normalizedMotherCompany;
                } else if (key === "advertising_company_id") {
                    value = normalizedAdvertisingCompanyId;
                } else if (key === "notes") {
                    value = normalizeOptionalText(value);
                } else if (
                    key === "from_date" ||
                    key === "to_date"
                ) {
                    value = normalizeDate(value);
                } else if (typeof value === "string") {
                    value = value.trim();
                }

                request.input(
                    parameterName,
                    field.type,
                    value
                );

                setClauses.push(
                    `${key} = @${parameterName}`
                );
            });

            if (nationalIdChanged) {
                request.input(
                    "security_situation",
                    sql.NVarChar(100),
                    securitySituation
                );

                setClauses.push(
                    "Security_Situation = @security_situation"
                );
            }

            await request.query(`
                UPDATE dbo.temporary_coordinator
                SET ${setClauses.join(", ")}
                WHERE id = @id
                  AND isdeleted = 0;
            `);

            const updatedResult = await pool
                .request()
                .input("id", sql.Int, Number(id))
                .query(`
                    ${coordinatorSelectQuery}
                    WHERE tc.id = @id
                      AND tc.isdeleted = 0;
                `);

            if (!updatedResult.recordset.length) {
                return res.status(404).json({
                    message: "Temporary coordinator not found.",
                });
            }

            const coordinators = await getRetailNames(
                updatedResult.recordset
            );

            return res.status(200).json({
                message: "Temporary coordinator updated successfully.",
                coordinator: coordinators[0],
                updatedFields: [
                    ...updates.map(([key]) => key),
                    ...(nationalIdChanged
                        ? ["security_situation"]
                        : []),
                ],
            });

        } catch (error) {
            console.error("updateTemporaryCoordinator:", error);

            if (error.number === 547) {
                return res.status(400).json({
                    message: "The selected advertising company does not exist.",
                });
            }

            return res.status(500).json({
                message: "Failed to update temporary coordinator.",
                error: error.message,
            });
        }
    },

    /* ---------------------------------------------------------------------- */
    /* DELETE                                                                 */
    /* ---------------------------------------------------------------------- */

    deleteTemporaryCoordinator: async (req, res) => {
        try {
            const { id } = req.params;

            if (!isValidId(id)) {
                return res.status(400).json({
                    message: "Invalid temporary coordinator ID.",
                });
            }

            const pool = await retailPoolPromise;

            const result = await pool
                .request()
                .input("id", sql.Int, Number(id))
                .query(`
                    UPDATE dbo.temporary_coordinator
                    SET isdeleted = 1
                    WHERE id = @id
                      AND isdeleted = 0;

                    SELECT @@ROWCOUNT AS affectedRows;
                `);

            if (result.recordset[0].affectedRows === 0) {
                return res.status(404).json({
                    message: "Temporary coordinator not found.",
                });
            }

            return res.status(200).json({
                message: "Temporary coordinator deleted successfully.",
            });

        } catch (error) {
            console.error("deleteTemporaryCoordinator:", error);

            return res.status(500).json({
                message: "Failed to delete temporary coordinator.",
                error: error.message,
            });
        }
    },
};

export default TemporaryCoordinatorController;
