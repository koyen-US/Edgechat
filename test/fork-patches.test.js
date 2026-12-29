import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import initSqlJs from "sql.js";

import { runScheduledGc } from "../worker/src/gc.js";
import { createMessageSubmission } from "../worker/src/message-submission.js";
import { submitExternalMessage } from "../worker/src/external-message-submission.js";
import { hasSensitiveContent } from "../worker/src/sensitive-filter.js";
import { createD1Adapter } from "./support/d1.js";

const SQL = await initSqlJs();
const schemaSql = readFileSync(new URL("../worker/schema.sql", import.meta.url), "utf8");

test("敏感词：归一化拦截拆字与诈骗词，正常消息放行", () => {
	assert.equal(hasSensitiveContent("刷单兼职赚钱"), true);
	assert.equal(hasSensitiveContent("习*近*平"), true);
	assert.equal(hasSensitiveContent("x i j i n p i n g"), true);
	assert.equal(hasSensitiveContent("今天天气不错，一起吃饭"), false);
	assert.equal(hasSensitiveContent("hello world"), false);
	assert.equal(hasSensitiveContent(""), false);
});

test("敏感词：站内发送命中拒绝且不落库", async () => {
	let persisted = false;
	const submit = createMessageSubmission({
		persistMessage: async () => { persisted = true; return { message: {}, created: true }; },
		resolveMentions: async () => [],
		resolveReply: async () => ({}),
		resolveDmBlockStatus: async () => ({}),
	});
	const env = { DB: {} };
	const meta = { room: { kind: "public", id: 1 }, principal: { userId: 1 } };
	await assert.rejects(
		() => submit(env, meta, { content: "加微信刷单兼职" }),
		(error) => error.code === "sensitive_content" && error.status === 403,
	);
	assert.equal(persisted, false);
	const ok = await submit(env, meta, { content: "正常消息" });
	assert.equal(ok.created, true);
	assert.equal(persisted, true);
});

test("敏感词：外部桥接回流命中拒绝", async () => {
	await assert.rejects(
		() => submitExternalMessage({ DB: {} }, { room: { id: 1 }, payload: { content: "六四事件" } }),
		(error) => error.code === "sensitive_content",
	);
});

test("R2 容量上限：满 3GB 删最旧附件消息到 2.4GB 以下，对象走队列删除", async () => {
	const database = new SQL.Database();
	try {
		database.exec(schemaSql);
		database.run("INSERT INTO users (username, display_name, password_hash, password_salt) VALUES ('owner', 'owner', 'h', 's')");
		const userId = Number(database.exec("SELECT last_insert_rowid()")[0].values[0][0]);
		const channelId = Number(database.exec("SELECT id FROM channels WHERE name = 'general'")[0].values[0][0]);
		const MB = 1024 * 1024;
		// 6 条各 600MB 附件消息 = 3600MB > 3072MB(3GB) 上限，应删最旧 2 条降到 2400MB。
		for (let i = 1; i <= 6; i += 1) {
			const key = `${userId}/file-${i}`;
			database.run(
				"INSERT INTO uploaded_files (object_key, owner_user_id, filename, size) VALUES (?, ?, ?, ?)",
				[key, userId, `f${i}.bin`, 600 * MB],
			);
			database.run(
				"INSERT INTO messages (channel_id, sender_id, content, attachment_key, attachment_size) VALUES (?, ?, ?, ?, ?)",
				[channelId, userId, `m${i}`, key, 600 * MB],
			);
		}
		const deletedKeys = [];
		const env = {
			DB: createD1Adapter(database),
			FILES: { delete: async (key) => { deletedKeys.push(key); } },
		};
		const summary = await runScheduledGc(env);
		assert.equal(summary.storageCapMessagesDeleted, 2);
		assert.deepEqual(deletedKeys.sort(), [`${userId}/file-1`, `${userId}/file-2`]);
		const remaining = Number(database.exec("SELECT COALESCE(SUM(size),0) FROM uploaded_files")[0].values[0][0]);
		assert.equal(remaining, 2400 * MB);
		const messages = Number(database.exec("SELECT COUNT(*) FROM messages")[0].values[0][0]);
		assert.equal(messages, 4);
	} finally {
		database.close();
	}
});

test("R2 容量上限：未超限不删，R2_STORAGE_CAP_MB=0 关闭", async () => {
	for (const cap of [undefined, "0"]) {
		const database = new SQL.Database();
		try {
			database.exec(schemaSql);
			database.run("INSERT INTO users (username, display_name, password_hash, password_salt) VALUES ('o', 'o', 'h', 's')");
			const userId = Number(database.exec("SELECT last_insert_rowid()")[0].values[0][0]);
			const channelId = Number(database.exec("SELECT id FROM channels WHERE name = 'general'")[0].values[0][0]);
			const size = cap === "0" ? 4096 * 1024 * 1024 : 100 * 1024 * 1024;
			database.run("INSERT INTO uploaded_files (object_key, owner_user_id, size) VALUES ('k1', ?, ?)", [userId, size]);
			database.run(
				"INSERT INTO messages (channel_id, sender_id, content, attachment_key, attachment_size) VALUES (?, ?, 'm', 'k1', ?)",
				[channelId, userId, size],
			);
			const env = { DB: createD1Adapter(database), FILES: { delete: async () => {} } };
			if (cap !== undefined) env.R2_STORAGE_CAP_MB = cap;
			const summary = await runScheduledGc(env);
			assert.equal(summary.storageCapMessagesDeleted, 0);
			assert.equal(Number(database.exec("SELECT COUNT(*) FROM messages")[0].values[0][0]), 1);
		} finally {
			database.close();
		}
	}
});
