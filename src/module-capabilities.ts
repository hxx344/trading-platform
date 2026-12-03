export type CapabilityPresence = 'required' | 'optional' | 'absent';

export type CapabilityDeclaration<Key extends string> = Readonly<Partial<Record<Key, CapabilityPresence>>>;
type CapabilityChecks<Key extends string> = Readonly<Record<Key, (value: unknown) => boolean>>;

export function isModuleCallback(value: unknown): boolean {
  return typeof value === 'function';
}

/** Validate the concrete bindings supplied by the domain. A declaration never supplies a binding. */
export function bindModuleCapabilities<Key extends string, Bindings extends object>(
  name: string,
  checks: CapabilityChecks<Key>,
  declaration: CapabilityDeclaration<NoInfer<Key>>,
  bindings: Bindings,
): Bindings {
  const rules = declaration as Record<PropertyKey, unknown>;
  for (const key of Reflect.ownKeys(rules)) {
    const presence = rules[key];
    if (!Object.hasOwn(checks, key) || (presence !== 'required' && presence !== 'optional' && presence !== 'absent')) {
      throw new Error(`${name} 声明了未知能力：${String(key)}`);
    }
  }
  for (const key of Reflect.ownKeys(bindings)) {
    if (!Object.hasOwn(checks, key)) throw new Error(`${name} 绑定了未知能力：${String(key)}`);
  }

  const values = bindings as Partial<Record<Key, unknown>>;
  for (const key of Object.keys(checks) as Key[]) {
    const presence = Object.hasOwn(declaration, key) ? declaration[key] : 'absent';
    const value = values[key];
    if (value === undefined) {
      if (presence === 'required') throw new Error(`${name} 缺少必需能力：${key}`);
      continue;
    }
    if (presence === 'absent') throw new Error(`${name} 绑定了未声明的能力：${key}`);
    if (!Object.hasOwn(bindings, key) || !checks[key](value)) throw new Error(`${name} 能力绑定无效：${key}`);
  }
  return bindings;
}

export type ModuleHost = 'executor' | 'market' | 'dex';

export type OwnedCapabilityDeclaration<Key extends string> = Readonly<{
  owner: ModuleHost;
  capabilities: CapabilityDeclaration<Key>;
}>;

/** The caller supplies the actual host independently of the module's declaration. */
export function bindOwnedModuleCapabilities<Key extends string, Bindings extends object>(
  host: ModuleHost,
  name: string,
  checks: CapabilityChecks<Key>,
  declaration: OwnedCapabilityDeclaration<NoInfer<Key>>,
  bindings: Bindings,
): Bindings {
  if (!Object.hasOwn(declaration, 'owner') || declaration.owner !== host) {
    throw new Error(`${name} 归属 ${declaration.owner ?? '未声明'}，不能装配到 ${host}`);
  }
  return bindModuleCapabilities(name, checks, declaration.capabilities, bindings);
}
