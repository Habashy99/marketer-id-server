
import crypto from "node:crypto";
import { Agent, fetch as hrFetch } from "undici";

const HR_API_BASE_URL = process.env.HR_API_BASE_URL;
const HR_AES_KEY = process.env.HR_AES_KEY;
const HR_AES_IV = process.env.HR_AES_IV;
const HR_API_SECRET = process.env.HR_API_SECRET;

const CURRENT_YEAR = new Date().getFullYear();

/* -------------------------------------------------------------------------- */
/* Configuration                                                              */
/* -------------------------------------------------------------------------- */

function validateConfiguration() {
  if (!HR_API_BASE_URL || !HR_AES_KEY || !HR_AES_IV || !HR_API_SECRET) {
    throw new Error("HR API configuration is incomplete");
  }

  const key = Buffer.from(HR_AES_KEY, "utf8");
  const iv = Buffer.from(HR_AES_IV, "utf8");

  if (key.length !== 32) {
    throw new Error("HR AES key must be exactly 32 bytes");
  }

  if (iv.length !== 16) {
    throw new Error("HR AES IV must be exactly 16 bytes");
  }
}

/* -------------------------------------------------------------------------- */
/* HR HTTPS Dispatcher                                                        */
/* -------------------------------------------------------------------------- */

// تجاهل التحقق من شهادة SSL لاتصال HR فقط.
const hrDispatcher = new Agent({
  connect: {
    rejectUnauthorized: false,
  },
});

/* -------------------------------------------------------------------------- */
/* Encryption                                                                 */
/* -------------------------------------------------------------------------- */

function encryptNationalId(nationalId) {
  const cipher = crypto.createCipheriv(
    "aes-256-cbc",
    Buffer.from(HR_AES_KEY, "utf8"),
    Buffer.from(HR_AES_IV, "utf8"),
  );

  const encrypted = Buffer.concat([
    cipher.update(String(nationalId), "utf8"),
    cipher.final(),
  ]);

  return encrypted.toString("base64");
}

/* -------------------------------------------------------------------------- */
/* Decryption                                                                 */
/* -------------------------------------------------------------------------- */

function decryptResponse(encryptedResponse) {
  const decipher = crypto.createDecipheriv(
    "aes-256-cbc",
    Buffer.from(HR_AES_KEY, "utf8"),
    Buffer.from(HR_AES_IV, "utf8"),
  );

  const decrypted = Buffer.concat([
    decipher.update(Buffer.from(encryptedResponse, "base64")),
    decipher.final(),
  ]);

  return JSON.parse(decrypted.toString("utf8"));
}

/* -------------------------------------------------------------------------- */
/* Signature                                                                  */
/* -------------------------------------------------------------------------- */

function generateSignature(timestamp, method, requestPath) {
  const dataToSign = `${timestamp}${method}${requestPath}`;

  return crypto
    .createHmac("sha256", HR_API_SECRET)
    .update(dataToSign)
    .digest("hex")
    .toLowerCase();
}

/* -------------------------------------------------------------------------- */
/* Response Normalization                                                     */
/* -------------------------------------------------------------------------- */

function normalizeHrResponse(data) {
  if (Array.isArray(data)) {
    return data[0] ?? null;
  }

  if (data && typeof data === "object") {
    return data;
  }

  return null;
}

function normalizeDate(value) {
  if (!value) return null;

  const date = new Date(value);

  if (Number.isNaN(date.getTime())) {
    return null;
  }

  return date.toISOString().slice(0, 10);
}

/* -------------------------------------------------------------------------- */
/* HR Status                                                                  */
/* -------------------------------------------------------------------------- */

function evaluateHrStatus(fireDate) {
  // عدم وجود تاريخ ترك عمل يعني أن الموظف سليم.
  if (!fireDate) {
    return {
      isSafe: true,
      status: "سليم",
      yearsSinceLeaving: null,
    };
  }

  const fireYear = Number(fireDate.slice(0, 4));

  if (!Number.isInteger(fireYear)) {
    throw new Error("Invalid employee fire date");
  }

  const yearsSinceLeaving = CURRENT_YEAR - fireYear;

  // سنتان أو أكثر = سليم.
  // أقل من سنتين = غير سليم.
  const isSafe = yearsSinceLeaving >= 2;

  return {
    isSafe,
    status: isSafe ? "سليم" : "غير سليم",
    yearsSinceLeaving,
  };
}

/* -------------------------------------------------------------------------- */
/* HR Check                                                                   */
/* -------------------------------------------------------------------------- */

async function checkEmployeeByNationalId(nationalId) {
  validateConfiguration();

  const normalizedNationalId = String(nationalId ?? "").trim();

  if (!/^\d{14}$/.test(normalizedNationalId)) {
    throw new Error("Invalid national ID number");
  }

  // تشفير الرقم القومي قبل إرساله إلى HR.
  const encryptedNationalId = encryptNationalId(normalizedNationalId);

  const url = new URL("/GETEmpStartWork", HR_API_BASE_URL);

  url.searchParams.set("NationalNo", encryptedNationalId);

  // نفس Query String الذي سيتم إرساله فعليًا.
  const requestPath = url.pathname + url.search;

  const timestamp = Math.floor(Date.now() / 1000).toString();

  // التوقيع باستخدام POST.
  const signature = generateSignature(
    timestamp,
    "POST",
    requestPath,
  );

  // استخدام fetch من نفس إصدار undici المستخدم في Agent.
  const response = await hrFetch(url.toString(), {
    method: "POST",

    // تجاهل شهادة SSL في طلب HR فقط.
    dispatcher: hrDispatcher,

    headers: {
      "X-Timestamp": timestamp,
      "X-Signature": signature,
      Accept: "application/json, text/plain, */*",
    },

    signal: AbortSignal.timeout(20000),
  });

  const responseBody = await response.text();

  if (!response.ok) {
    console.error("HR API response error:", {
      status: response.status,
      statusText: response.statusText,
      body: responseBody.slice(0, 2000),
      method: "POST",
      path: url.pathname,
    });

    throw new Error(
      `HR API request failed with status ${response.status}: ${responseBody.slice(0, 500)}`,
    );
  }

  if (!responseBody.trim()) {
    throw new Error("HR API returned an empty response");
  }

  // فك تشفير رد HR.
  const decryptedData = decryptResponse(responseBody.trim());

  const employee = normalizeHrResponse(decryptedData);

  if (!employee) {
    return {
      found: false,
      message: "Employee not found in HR system",
      employee: null,
    };
  }

  const startWorkDate = normalizeDate(employee.EmpStartWork);
  const fireDate = normalizeDate(employee.EmpFireDate);

  const hrStatus = evaluateHrStatus(fireDate);

  return {
    found: true,
    employee: {
      employeeId: employee.EmpID2 ?? null,
      employeeName: employee.Empname ?? null,
      startWorkDate,
      fireDate,
      yearsSinceLeaving: hrStatus.yearsSinceLeaving,
      isSafe: hrStatus.isSafe,
      status: hrStatus.status,
      currentYear: CURRENT_YEAR,
    },
  };
}

/* -------------------------------------------------------------------------- */
/* Controller                                                                 */
/* -------------------------------------------------------------------------- */

const HrCheckController = {
  checkEmployeeByNationalId,

  checkEmployee: async (req, res) => {
    try {
      const { nationalId } = req.body;

      const result = await checkEmployeeByNationalId(nationalId);

      return res.status(200).json({
        success: true,
        ...result,
      });
    } catch (error) {
      console.error("HR check error:", {
        message: error.message,
        cause: error.cause?.message,
        code: error.code,
        name: error.name,
      });

      return res.status(500).json({
        success: false,
        message: "Failed to check employee in HR system",
        error: error.message,
      });
    }
  },
};

export default HrCheckController;
