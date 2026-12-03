// Agent Pi Durable chạy một prompt qua OpenRouter, gọi tool khi cần và in câu trả lời.
// Chạy từ thư mục gốc sau khi cài dependency, build và đặt OPENROUTER_API_KEY:
//   node --conditions=source --experimental-strip-types packages/durable/test/examples/47-minimal-agent.ts --debug "Đọc README.md và tóm tắt."
import { parseArgs } from "node:util";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Message, ToolCall } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { openrouterProvider } from "@earendil-works/pi-ai/providers/openrouter";
import type { SpanOptions, TelemetryContext, TelemetrySpan } from "@earendil-works/pi-telemetry";
import { NodeExecutionEnv } from "../../src/env/node.ts";
import {
	AssistantEntry,
	createRegistry,
	defineExtension,
	GenerationTask,
	Harness,
	hook,
	LiveDoc,
	section,
	type TaskId,
	ToolTask,
} from "../../src/index.ts";
import { openNodeSqliteStorage } from "../../src/storage/sqlite/node.ts";
import { CodingTools } from "../../src/tools/index.ts";

// Đặt prompt trong dấu ngoặc kép để shell truyền cả câu thành một đối số.
// --model chọn mã model trên OpenRouter. --debug bật nhật ký thực thi task.
// --db chọn file phiên. Dùng cùng đường dẫn để tiếp tục hội thoại trước đó.
const { positionals, values } = parseArgs({
	allowPositionals: true,
	options: {
		debug: { type: "boolean" },
		model: { type: "string", default: "openai/gpt-5-mini" },
		db: { type: "string", default: "./session.sqlite" },
	},
});
const prompt = positionals[0];
if (positionals.length !== 1 || !prompt?.trim()) {
	console.error('Usage: 47-minimal-agent.ts [--debug] [--model MODEL_ID] [--db PATH] "prompt"');
	process.exit(2);
}
if (!process.env.OPENROUTER_API_KEY?.trim()) {
	console.error("Set OPENROUTER_API_KEY to run the agent.");
	process.exit(2);
}

// Context được truyền qua các lệnh của Durable. BACKGROUND_CONTEXT không gắn tín hiệu hủy.
const context = BACKGROUND_CONTEXT;

// Trace ghi các bước theo thời điểm xảy ra. stdout dành cho câu trả lời đang stream.
const startedAt = performance.now();
function trace(step: string): void {
	console.error(`[trace +${Math.round(performance.now() - startedAt)}ms] ${step}`);
}

function brief(text: string): string {
	const line = text.trim().replace(/\s+/g, " ");
	return line.length > 100 ? `${line.slice(0, 100)}…` : line;
}

function toolAction(call: ToolCall): string {
	// Tham số thô do model tạo có thể thiếu hoặc sai kiểu trước khi tool kiểm tra.
	const path = call.arguments.path;
	if ((call.name === "read" || call.name === "write" || call.name === "edit") && typeof path === "string") {
		return `${call.name} ${brief(path)}`;
	}
	const command = call.arguments.command;
	if (call.name === "bash" && typeof command === "string") return `bash: ${brief(command)}`;
	return call.name;
}

// Chỉ xem trước vài thông điệp gần nhất. Kết quả tool và chỉ dẫn hệ thống chỉ hiện nhãn.
function summarizeMessage(message: Message): string {
	if (message.role === "system") return "system";
	if (message.role === "toolResult") return `toolResult ${message.toolName} (call_id=${message.toolCallId})`;
	const text =
		typeof message.content === "string"
			? message.content
			: message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join(" ");
	if (text.trim()) return `${message.role}: ${JSON.stringify(brief(text))}`;
	if (message.role !== "assistant") return message.role;
	const tools = message.content.flatMap((part) => (part.type === "toolCall" ? [part.name] : []));
	return `assistant: ${message.stopReason}${tools.length ? ` (${brief(tools.join(", "))})` : ""}`;
}

// Chuyển sự kiện Durable thành các mốc có thể đối chiếu với ID trong SQLite.
async function startDebugSpan<T>(options: SpanOptions, run: (span: TelemetrySpan) => T | Promise<T>): Promise<T> {
	const taskId = options.attributes?.["task.id"];
	const prefix = taskId === undefined ? "" : `task #${taskId} · `;
	const taskPhase = options.name === "pi.durable.phase";
	if (taskPhase && options.attributes?.resumed) trace(`${prefix}${options.attributes["task.name"]} · resumed`);
	return run({
		startSpan: startDebugSpan,
		addEvent: (event, attributes) => {
			switch (event) {
				case "pi.durable.entry":
					trace(
						`entry #${attributes?.["entry.id"]} · ${attributes?.["entry.kind"]} · committed${taskId === undefined ? "" : ` · task #${taskId}`}`,
					);
					break;
				case "pi.durable.submission": {
					const answer = attributes?.["answer.entry_id"];
					trace(
						`submission #${attributes?.["submission.id"]} · ${attributes?.status}${answer === undefined ? "" : ` · answer entry #${answer}`}`,
					);
					break;
				}
				case "pi.durable.replay":
					trace(`${prefix}replay · ${attributes?.["tool.name"]}`);
					break;
				case "pi.durable.report":
					trace(`${prefix}${attributes?.type}${attributes?.reason ? ` (${attributes.reason})` : ""}`);
					break;
			}
		},
		setAttributes: (attributes) => {
			if (options.name === "pi.durable.submit" && attributes["submission.id"] !== undefined) {
				const conversationId = options.attributes?.["conversation.id"];
				trace(
					`submission #${attributes["submission.id"]} · ${attributes.result} · conversation #${conversationId}`,
				);
			}
			if (
				attributes.outcome === "waiting" ||
				attributes.outcome === "sleeping" ||
				attributes.outcome === "aborted"
			) {
				trace(`${prefix}${options.attributes?.["task.name"]} · ${attributes.outcome}`);
			}
		},
		setStatus: (status) => {
			if (taskPhase && status.status === "error" && status.error) {
				trace(`${prefix}${status.error.name}: ${brief(status.error.message)}`);
			}
		},
		addLink: () => {},
	});
}

const telemetry: TelemetryContext | undefined = values.debug ? { startSpan: startDebugSpan } : undefined;

// Provider đọc API key từ biến môi trường. Kiểm tra mã model trong danh mục cục bộ
// trước khi mở phiên, để lỗi gõ sai hiện ngay trên CLI.
const model = { provider: "openrouter", modelId: values.model };
const models = createModels();
models.setProvider(openrouterProvider());
if (!models.getModel(model.provider, model.modelId)) {
	console.error(`Unknown OpenRouter model: ${model.modelId}`);
	process.exit(2);
}

// Registry tập hợp các extension. CodingTools cấp bốn tool: read, write, edit và bash.
// Hai section bên dưới bổ sung vai trò của agent và thư mục làm việc vào system prompt.
const cwd = process.cwd();
const registry = createRegistry();
registry.install(CodingTools);
registry.install(
	defineExtension({
		name: "minimal-agent",
		sections: [
			section("preamble", () => "You are a coding agent. Use the available tools to complete the user's task.", {
				tag: false,
			}),
			section("cwd", () => cwd),
		],
		// Hook chạy ngay ở các mốc thực thi. Trả về undefined để giữ nguyên request và kết quả tool.
		hooks: values.debug
			? [
					hook(GenerationTask, {
						beforeRequest: (request, api) => {
							const recent = request.messages.slice(-4).map(summarizeMessage);
							const omitted = request.messages.length - recent.length;
							const action =
								request.messages.at(-1)?.role === "toolResult" ? "request with tool results" : "request";
							trace(
								`task #${api.taskId} · pi.generation · ${action} · context (${request.messages.length} messages): ${omitted ? `… ${omitted} earlier → ` : ""}${recent.join(" → ")}`,
							);
							return undefined;
						},
						afterResponse: (message, api) => {
							const calls = message.content.filter((part) => part.type === "toolCall");
							trace(`task #${api.taskId} · pi.generation · ${message.stopReason} · ${calls.length} tool calls`);
							for (const call of calls) {
								trace(`task #${api.taskId} · tool call · ${toolAction(call)} · call_id=${call.id}`);
							}
						},
					}),
					hook(ToolTask, {
						beforeTool: (call, api) => {
							trace(`task #${api.taskId} · pi.tool · start · ${toolAction(call)} · call_id=${call.id}`);
							return undefined;
						},
						afterTool: (call, result, api) => {
							trace(
								`task #${api.taskId} · pi.tool · ${call.name} · ${result.isError ? "error" : "result"} · call_id=${call.id}`,
							);
							return undefined;
						},
					}),
				]
			: [],
	}),
);
// Tool đọc, sửa file và chạy lệnh qua NodeExecutionEnv, lấy cwd làm điểm xuất phát.
// Gỡ OPENROUTER_API_KEY khỏi môi trường truyền trực tiếp cho shell con.
const env = new NodeExecutionEnv({ cwd, shellEnv: { OPENROUTER_API_KEY: undefined } });

// SQLite lưu lịch sử và checkpoint của task trên đĩa. Mở lại cùng file để
// khôi phục phiên. Khi submit() khởi động bộ lập lịch, task đang dở có thể chạy tiếp.
const storage = await openNodeSqliteStorage(values.db);
const harness = await Harness.open(storage, { models, registry, telemetry, env: () => env }, context);

try {
	// root() lấy lại hội thoại đã lưu hoặc tạo mới. Cập nhật cấu hình để
	// model và thư mục làm việc của lần chạy này cũng áp dụng khi mở lại phiên.
	const root = await harness.root(context);
	await root.configure({ model, cwd }, context);
	if (values.debug) trace(`conversation #${root.id} · SQLite ${values.db}`);
	// pi.live nhận các phần phản hồi đã commit theo từng đợt khi model còn đang sinh văn bản.
	// Đăng ký trước submit() để nhận được cập nhật ngay từ lúc lượt chạy bắt đầu.
	const watch = await harness.watchDoc(LiveDoc, root.id, context);
	if (!watch) throw new Error("Missing live conversation state");
	let printed = "";
	let printedTask: TaskId | undefined;
	const printText = (taskId: TaskId | undefined, text: string): void => {
		if (text === "") return;
		if (taskId === printedTask && printed.startsWith(text)) return;
		// Sau vòng tool hoặc khi model thử lại với nội dung khác, bắt đầu một đoạn mới.
		if (taskId !== printedTask || !text.startsWith(printed)) {
			if (printed && !printed.endsWith("\n")) process.stdout.write("\n");
			printed = "";
		}
		process.stdout.write(text.slice(printed.length));
		printed = text;
		printedTask = taskId;
	};
	const startedToolOutput = new Set<string>();
	watch.start(async (call) => {
		if (call.kind !== "value") return;
		const run = call.value?.run;
		const message = call.value?.generation?.message;
		if (run && message) {
			const text = message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("");
			if (values.debug && text && printedTask !== run.taskId)
				trace(`task #${run.taskId} · pi.generation · text streaming`);
			printText(run.taskId, text);
		}
		if (!values.debug) return;
		for (const slot of [...(call.value?.tools ?? []), ...(call.value?.nestedTools ?? [])]) {
			if (!slot.output || startedToolOutput.has(slot.callId)) continue;
			startedToolOutput.add(slot.callId);
			trace(`${slot.taskId === undefined ? "" : `task #${slot.taskId} · `}pi.tool · ${slot.name} · output started`);
		}
	});

	const submission = await root.submit({ type: "input", content: prompt }, context);
	const settled = await submission.wait(context).finally(() => watch.stop());
	if (settled.status !== "done" || settled.type !== "input") {
		throw new Error(`Submission did not produce an answer: ${JSON.stringify(settled)}`);
	}
	// Bản lưu cuối có thể chứa đoạn cuối chưa được gửi qua watch. Chỉ in phần còn thiếu.
	const entry = await root.commit((tx) => tx.entry(AssistantEntry, settled.answer), context);
	const reply = entry?.model?.[0];
	if (!entry || reply?.role !== "assistant") throw new Error("Missing assistant answer");
	printText(entry.byTaskId, reply.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join(""));
	if (printed && !printed.endsWith("\n")) process.stdout.write("\n");
} finally {
	// Đóng Harness và kết nối SQLite, kể cả khi model trả lỗi.
	await harness.close(context);
}
