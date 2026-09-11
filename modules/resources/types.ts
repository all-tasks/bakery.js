export interface Actor {
  kind: string;
  id: string;
}

export interface FieldAnnotation {
  classification?: 'public' | 'internal' | 'confidential' | 'restricted';
  description?: string;
  example?: unknown;
}

export interface ResourceDefinitionV1 {
  version: 1;
  id: string;
  name: string;
  description?: string;
  schema: Record<string, unknown>;
  fields?: Record<string, FieldAnnotation>;
  relations?: ReadonlyArray<ResourceRelation>;
  security?: Record<string, unknown>;
}

export interface ResourceRelation {
  name: string;
  from: string;
  target: { resourceId: string; field: string };
  cardinality: 'one' | 'many';
  required?: boolean;
}

export interface ResourceBundleV1 {
  version: 1;
  resources: ReadonlyArray<ResourceDefinitionV1>;
}

export interface ResourceSnapshot extends ResourceDefinitionV1 {
  uid: string;
  revision: number;
}

export interface ResourceField {
  uid: string;
  resourceId: string;
  revision: number;
  pointer: string;
  schema: Record<string, unknown>;
  annotation?: FieldAnnotation;
}

export interface ResourceAuditEvent {
  resourceId: string;
  revision: number;
  operation: 'import' | 'update';
  actor: Actor;
}

export interface UpdateResourceOptions {
  expectedRevision: number;
  actor: Actor;
}

export interface ResourceCatalogOptions {
  uid?: () => string;
}
