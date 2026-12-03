// Xem lịch sử và task của agent SQLite bằng một lệnh từ thư mục gốc:
//   node packages/durable/test/examples/48-view-agent-session.ts --db ./agent-demo.sqlite
import { DatabaseSync } from "node:sqlite";
import { parseArgs } from "node:util";
import type { EntryRecord } from "../../src/types.ts";

const { values } = parseArgs({
	options: {
		db: { type: "string", default: "./session.sqlite" },
		full: { type: "boolean" },
		id: { type: "string" },
		entry: { type: "string" },
		task: { type: "string" },
	},
});

// record_ids là danh mục ID dùng chung. Một số ID vẫn còn trong danh mục
// sau khi bản ghi chi tiết đã được dọn, nên nối các bảng bằng LEFT JOIN.
const recordsFrom = `FROM record_ids AS ids
	LEFT JOIN conversations AS c ON ids.id = c.id AND ids.record_type = 'conversation'
	LEFT JOIN documents AS d ON ids.id = d.id AND ids.record_type = 'document'
	LEFT JOIN entries AS e ON ids.id = e.id AND ids.record_type = 'entry'
	LEFT JOIN submissions AS s ON ids.id = s.id AND ids.record_type = 'submission'
	LEFT JOIN tasks AS t ON ids.id = t.id AND ids.record_type = 'task'`;

function printText(text: string, id: number): void {
	const lines = text.trim().split(/\r?\n/);
	const preview = values.full ? lines : lines.slice(0, 5).join("\n").slice(0, 400).split("\n");
	for (const line of preview) console.log(`  ${line}`);
	if (!values.full && preview.join("\n") !== lines.join("\n")) {
		console.log(`  … Xem đầy đủ bằng --entry ${id} hoặc --full.`);
	}
}

function printEntry(entry: EntryRecord): void {
	const reference = `[mục #${entry.id} · hội thoại #${entry.conversationId}${entry.byTaskId === undefined ? "" : ` · task #${entry.byTaskId}`}]`;
	const messages = entry.model ?? [];
	if (messages.length === 0) console.log(`\n${entry.kind} ${reference}`);
	for (const message of messages) {
		if (message.role === "toolResult") {
			console.log(`\nKết quả tool ${message.toolName}${message.isError ? " (lỗi)" : ""} ${reference}`);
		} else if (message.role === "assistant") {
			const callsTool = message.content.some((part) => part.type === "toolCall");
			console.log(`\n${callsTool ? "Model yêu cầu gọi tool" : "Model trả lời"} ${reference}`);
		} else {
			console.log(`\n${message.role === "user" ? "Bạn" : "Chỉ dẫn hệ thống"} ${reference}`);
		}
		if (typeof message.content === "string") {
			printText(message.content, entry.id);
			continue;
		}
		for (const part of message.content) {
			if (part.type === "text") printText(part.text, entry.id);
			if (part.type === "toolCall") printText(`${part.name} ${JSON.stringify(part.arguments)}`, entry.id);
		}
	}
}

try {
	// Mở chỉ đọc để xem dữ liệu đã commit mà không tạo file mới hoặc đổi phiên.
	const db = new DatabaseSync(values.db, { readOnly: true });
	try {
		const detailOptions = [values.id, values.entry, values.task].filter((value) => value !== undefined);
		if (detailOptions.length > 1) throw new Error("Chọn một trong ba tùy chọn --id, --entry hoặc --task.");
		if (detailOptions.length === 1) {
			const id = Number(detailOptions[0]);
			if (!Number.isSafeInteger(id) || id < 1) throw new Error("ID phải là số nguyên dương.");
			const row = db
				.prepare(`SELECT ids.record_type, COALESCE(c.record, d.record, e.record, s.record, t.record)
				AS record ${recordsFrom} WHERE ids.id = ?`)
				.get(id);
			const expectedType = values.entry !== undefined ? "entry" : values.task !== undefined ? "task" : undefined;
			if (!row || (expectedType !== undefined && row.record_type !== expectedType)) {
				throw new Error(
					`Không tìm thấy ID ${id}${expectedType === undefined ? "" : ` thuộc loại ${expectedType}`}.`,
				);
			}
			if (row.record === null) throw new Error(`ID ${id} thuộc loại ${row.record_type}. Bản ghi đã được dọn.`);
			const record: unknown = JSON.parse(String(row.record));
			if (row.record_type === "document") {
				// Nội dung tài liệu nằm trong các phiên bản, bên cạnh thông tin định danh.
				const revisions = db
					.prepare(`SELECT seq, kind, version, content FROM document_revisions
					WHERE document_id = ? ORDER BY seq`)
					.all(id);
				console.log(
					JSON.stringify(
						{
							record,
							revisions: revisions.map(({ content, ...revision }) => ({
								...revision,
								content: JSON.parse(String(content)),
							})),
						},
						null,
						2,
					),
				);
			} else {
				console.log(JSON.stringify(record, null, 2));
			}
		} else {
			console.log(`Phiên SQLite: ${values.db}\n\nDanh mục ID · dùng --id SỐ để xem chi tiết`);
			const records = db
				.prepare(`SELECT ids.id,
				CASE ids.record_type
					WHEN 'conversation' THEN 'Hội thoại'
					WHEN 'document' THEN 'Tài liệu trạng thái'
					WHEN 'entry' THEN 'Mục hội thoại'
					WHEN 'submission' THEN 'Lượt gửi'
					WHEN 'task' THEN 'Task'
				END AS label,
				CASE
					WHEN COALESCE(c.id, d.id, e.id, s.id, t.id) IS NULL THEN 'Đã dọn bản ghi'
					WHEN s.id IS NOT NULL THEN format('%s · %s · mục #%s · trả lời #%s',
						json_extract(s.record, '$.type'), s.status, COALESCE(json_extract(s.record, '$.entry'), '—'),
						COALESCE(json_extract(s.record, '$.answer'), '—'))
					ELSE COALESCE(json_extract(d.record, '$.kind'), json_extract(e.record, '$.kind'),
						json_extract(t.record, '$.kind'), 'Hội thoại')
				END AS summary
				${recordsFrom} ORDER BY ids.id`)
				.iterate();
			for (const row of records) console.log(`#${row.id} · ${row.label} · ${row.summary}`);

			console.log("\nLịch sử hội thoại");
			// commit_seq giữ thứ tự ghi. byTaskId nối kết quả với task đã tạo nó.
			for (const row of db.prepare("SELECT record FROM entries ORDER BY commit_seq, id").iterate()) {
				printEntry(JSON.parse(String(row.record)) as EntryRecord);
			}

			console.log("\nTask · pi.generation gọi model, pi.tool chạy tool");
			// record là JSON. Checkpoint hoặc kết quả có mặt tùy trạng thái của task.
			console.table(
				db
					.prepare(`SELECT id, conversation_id, json_extract(record, '$.kind') AS task, status,
						json_extract(record, '$.state.checkpoint.phase') AS phase,
						json_extract(record, '$.state.outcome.status') AS outcome
						FROM tasks ORDER BY id`)
					.all(),
			);
		}
	} finally {
		db.close();
	}
} catch (error) {
	console.error(error instanceof Error ? error.message : String(error));
	process.exitCode = 1;
}
