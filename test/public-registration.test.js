import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const loginPage = readFileSync(new URL("../frontend/src/pages/LoginPage.vue", import.meta.url), "utf8");
const router = readFileSync(new URL("../frontend/src/router.js", import.meta.url), "utf8");
const workerEntry = readFileSync(new URL("../worker/src/index.js", import.meta.url), "utf8");

test("开放注册：无需邀请码，邀请链接保留兼容", () => {
	assert.match(workerEntry, /app\.post\('\/api\/auth\/register'/);
	assert.match(workerEntry, /app\.post\('\/api\/register-links\/:token\/register'/);
	assert.match(router, /path: '\/register',/);
	assert.match(loginPage, /没有账号？<router-link to="\/register">注册<\/router-link>/);
});
