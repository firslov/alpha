import type { LlmClient, ToolDefinition } from 'agent-sh';

type ClientRoute = { readonly config?: { readonly provider?: string } };

/** StepThesis's step-5 endpoint rejects root oneOf on function parameters.
 * Install inside the admission guard, before the wire guards copy the schema.
 * Match the host-owned definition and leave its runtime validation untouched. */
export function guardStepThesisTaskSchema(client: LlmClient, schemas: WeakSet<ToolDefinition['input_schema']> | undefined): void {
  if (!schemas) return;
  const stream = client.stream;
  client.stream = function (options) {
    // Read the actual client route at send time; the same model ID can live
    // on multiple providers, and a session can switch providers in place.
    const { provider } = (this as unknown as ClientRoute).config ?? {};
    const tools = options.tools;
    if (provider !== 'StepThesis' || (options.model ?? this.model) !== 'step-5' || !tools?.length)
      return stream.call(this, options);
    const task = tools.find(tool => tool.type === 'function' && tool.function.name === 'conversation_task' &&
      tool.function.parameters !== undefined && schemas.has(tool.function.parameters));
    if (task?.type !== 'function' || !task.function.parameters) return stream.call(this, options);
    const { oneOf: _selector, ...parameters } = task.function.parameters;
    const description = `${task.function.description ?? ''} Specify exactly one of id or requestKey; with requestKey, omit offset and waitMs.`;
    const projected = { ...task, function: { ...task.function, parameters, description } };
    return stream.call(this, { ...options, tools: tools.map(tool => tool === task ? projected : tool) });
  };
}
