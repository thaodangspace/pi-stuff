/**
 * Catalog entries for the `junie` provider.
 *
 * Each entry is a Junie CLI model id: Junie resolves it to the real backend
 * (Anthropic, OpenAI, Google, xAI, or its own `junie-lite` routing).
 *
 * Context window, output limit and reasoning support are Junie's own numbers
 * where Junie reports them and conservative estimates otherwise. They only
 * affect pi-side accounting and display, never what Junie actually accepts.
 * Override or extend the list with `JUNIE_MODELS=id,id,...` or a JSON array in
 * `JUNIE_MODELS_JSON`.
 */

export interface JunieModelDef {
	id: string;
	name: string;
	reasoning: boolean;
	contextWindow: number;
	maxTokens: number;
	input: ("text" | "image")[];
}

const M = (
	id: string,
	name: string,
	options: { reasoning?: boolean; contextWindow?: number; maxTokens?: number } = {},
): JunieModelDef => ({
	id,
	name,
	reasoning: options.reasoning ?? true,
	contextWindow: options.contextWindow ?? 200_000,
	maxTokens: options.maxTokens ?? 32_000,
	input: ["text", "image"],
});

/**
 * Default catalog. Sorted roughly cheapest/fastest first, which is also the
 * order pi shows in the model picker.
 */
export const DEFAULT_MODELS: JunieModelDef[] = [
	M("junie-lite", "Junie Lite", { contextWindow: 1_000_000, maxTokens: 32_000 }),
	M("claude-haiku-5-5", "Claude Haiku 5.5"),
	M("gemini-3.8-flash", "Gemini 3.8 Flash", { contextWindow: 1_000_000 }),
	M("claude-sonnet-5-5", "Claude Sonnet 5.5", { contextWindow: 1_000_000 }),
	M("claude-fable-5-2", "Claude Fable 5.2", { contextWindow: 1_000_000 }),
	M("claude-opus-5-5", "Claude Opus 5.5", { contextWindow: 1_000_000, maxTokens: 64_000 }),
	M("gpt-6.1-terra", "GPT-6.1 Terra"),
	M("gpt-6.2-sol", "GPT-6.2 Sol"),
	M("gpt-6.2-astra", "GPT-6.2 Astra"),
	M("gemini-4-neon", "Gemini 4 Neon", { contextWindow: 1_000_000 }),
	M("grok-4.7", "Grok 4.7"),
];

function titleize(id: string): string {
	return id
		.split(/[-_.]/)
		.filter(Boolean)
		.map((part) => {
			if (/^\d/.test(part)) return part.toUpperCase();
			if (part === part.toUpperCase()) return part;
			return part.charAt(0).toUpperCase() + part.slice(1);
		})
		.join(" ");
}

/** Build the catalog for this process, honoring the environment overrides. */
export function resolveModels(env: NodeJS.ProcessEnv = process.env): JunieModelDef[] {
	const json = env.JUNIE_MODELS_JSON?.trim();
	if (json) {
		try {
			const parsed = JSON.parse(json) as Array<Partial<JunieModelDef> & { id?: string }>;
			if (Array.isArray(parsed)) {
				const models = parsed
					.filter((entry) => typeof entry?.id === "string" && entry.id.length > 0)
					.map((entry) => ({
						...M(String(entry.id), titleize(String(entry.name ?? entry.id))),
						...entry,
						id: String(entry.id),
						name: String(entry.name ?? titleize(String(entry.id))),
					}));
				if (models.length > 0) return models;
			}
		} catch (error) {
			process.stderr.write(
				`pi-junie-provider: ignoring invalid JUNIE_MODELS_JSON (${error instanceof Error ? error.message : String(error)})\n`,
			);
		}
	}

	const list = env.JUNIE_MODELS?.trim();
	if (list) {
		const ids = list
			.split(",")
			.map((id) => id.trim())
			.filter(Boolean);
		if (ids.length > 0) {
			const known = new Map(DEFAULT_MODELS.map((model) => [model.id, model]));
			return ids.map((id) => known.get(id) ?? M(id, titleize(id)));
		}
	}

	return DEFAULT_MODELS;
}
