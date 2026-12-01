import type { Vec3 } from './math3d';
import type { Mesh } from './mesh';

/**
 * The compiled Rust engine, loaded from `static/engine.wasm`.
 *
 * The module is a plain C ABI over linear memory: every call takes numbers and
 * pointers, so no generated bindings are needed and the binary stays small.
 *
 * Geometry is *owned* by Rust. The exported `verticesPtr` / `gpuPositionsPtr`
 * helpers return pointers into wasm memory, so hot paths can build
 * `Float32Array` views directly instead of copying (see `view`).
 */

interface EngineExports {
	memory: WebAssembly.Memory;
	toon_abi_version(): number;
	toon_alloc(size: number): number;
	toon_free(pointer: number, size: number): void;
	toon_mesh_new(vertices: number, vertexCount: number, triangles: number, triangleCount: number): number;
	toon_mesh_new_ex(
		vertices: number,
		vertexCount: number,
		triangles: number,
		triangleCount: number,
		triFace: number,
	): number;
	toon_mesh_free(handle: number): number;
	toon_mesh_triangles(handle: number): number;
	toon_mesh_vertex_count(handle: number): number;
	toon_mesh_topology_version(handle: number): number;
	toon_mesh_set_smooth(handle: number, smooth: number): number;
	toon_mesh_refit(handle: number, vertices: number): number;
	toon_mesh_vertices_ptr(handle: number): number;
	toon_mesh_normals_ptr(handle: number): number;
	toon_mesh_gpu_positions_ptr(handle: number): number;
	toon_mesh_gpu_normals_ptr(handle: number): number;
	toon_mesh_gpu_triangles(handle: number): number;
	toon_mesh_mask_ptr(handle: number): number;
	toon_mesh_mask_len(handle: number): number;
	toon_mesh_dirty_min(handle: number): number;
	toon_mesh_dirty_max(handle: number): number;
	toon_mesh_gpu_dirty_min(handle: number): number;
	toon_mesh_gpu_dirty_max(handle: number): number;
	toon_mesh_clear_dirty(handle: number): void;
	toon_mesh_raycast(
		handle: number,
		ox: number,
		oy: number,
		oz: number,
		dx: number,
		dy: number,
		dz: number,
		maxT: number,
	): number;
	toon_mesh_last_face(handle: number): number;
	toon_mesh_vertices_in_sphere(
		handle: number,
		cx: number,
		cy: number,
		cz: number,
		radius: number,
		out: number,
		capacity: number,
	): number;
	toon_mesh_sculpt(
		handle: number,
		kind: number,
		cx: number,
		cy: number,
		cz: number,
		radius: number,
		strength: number,
		hardness: number,
		inverted: number,
		falloff: number,
		pressure: number,
		sx: number,
		sy: number,
		sz: number,
		hasStroke: number,
		nx: number,
		ny: number,
		nz: number,
		hasNormal: number,
	): number;
	toon_mesh_set_mask(handle: number, values: number, count: number): number;
	toon_mesh_move_vertices(handle: number, indices: number, count: number, dx: number, dy: number, dz: number): number;
	toon_mesh_extrude(handle: number, faceIds: number, faceCount: number, amount: number): number;
	toon_mesh_subdivide(handle: number, levels: number): number;
	toon_mesh_cut(handle: number, ox: number, oy: number, oz: number, nx: number, ny: number, nz: number): number;
	toon_delta_begin(handle: number): number;
	toon_delta_commit(handle: number, id: number): number;
	toon_delta_discard(handle: number, id: number): void;
	toon_delta_apply(handle: number, id: number, forward: number): number;
	toon_delta_undo_depth(handle: number): number;
	toon_delta_redo_depth(handle: number): number;
}

export interface EngineHit {
	t: number;
	face: number;
}

/** Sculpt brush ids, in the same order as the Rust kernel. */
export const SculptKind = {
	draw: 0,
	clay: 1,
	smooth: 2,
	inflate: 3,
	grab: 4,
	snakeHook: 5,
	pinch: 6,
	crease: 7,
	flatten: 8,
	fill: 9,
	mask: 10,
	simplify: 11,
} as const;

export type SculptKindName = keyof typeof SculptKind;

export interface SculptOptions {
	kind: SculptKindName;
	center: Vec3;
	radius: number;
	strength: number;
	hardness?: number;
	inverted?: boolean;
	falloff?: 'smooth' | 'linear' | 'hard';
	pressure?: number;
	stroke?: Vec3;
	hitNormal?: Vec3;
}

export interface DirtySpan {
	/** First dirty vertex, or -1 when nothing changed. */
	minVertex: number;
	/** Last dirty vertex (inclusive). */
	maxVertex: number;
	/** First dirty GPU triangle corner, or -1. */
	minCorner: number;
	maxCorner: number;
}

export const ENGINE_ABI_VERSION = 2;

const NONE = 0xffffffff;

export class WasmEngine {
	readonly abi: number;
	/** Raw exports; the sculpt bridge reads geometry pointers from here. */
	readonly exports: EngineExports;
	private disposed = false;

	private constructor(exports: EngineExports) {
		this.exports = exports;
		this.abi = exports.toon_abi_version();
	}

	static fromBytes(bytes: ArrayBuffer | ArrayBufferView): WasmEngine | null {
		try {
			const module = new WebAssembly.Module(bytes as unknown as Uint8Array<ArrayBuffer>);
			const instance = new WebAssembly.Instance(module, {});
			const engine = new WasmEngine(instance.exports as unknown as EngineExports);
			if (engine.abi !== ENGINE_ABI_VERSION) {
				engine.dispose();
				return null;
			}
			return engine;
		} catch {
			return null;
		}
	}

	/** Loads the module, returning null when it is missing or incompatible. */
	static async load(url = '/engine.wasm'): Promise<WasmEngine | null> {
		try {
			const response = await fetch(url);
			if (!response.ok) return null;
			return WasmEngine.fromBytes(await response.arrayBuffer());
		} catch {
			return null;
		}
	}

	/** A live view over wasm memory. Never keep it across a wasm call. */
	view(pointer: number, length: number): Float32Array {
		return new Float32Array(this.exports.memory.buffer, pointer, length);
	}

	/** Copies a typed array into wasm memory and returns its pointer. */
	upload(values: Float32Array | Uint32Array): number {
		const pointer = this.exports.toon_alloc(values.byteLength);
		if (!pointer) throw new Error('wasm out of memory');
		if (values instanceof Float32Array) {
			new Float32Array(this.exports.memory.buffer, pointer, values.length).set(values);
		} else {
			new Uint32Array(this.exports.memory.buffer, pointer, values.length).set(values);
		}
		return pointer;
	}

	createMesh(vertices: Float32Array, triangles: Uint32Array, triFace?: Uint32Array): number {
		if (this.disposed) return 0;
		const vertexPointer = this.upload(vertices);
		const trianglePointer = this.upload(triangles);
		const facePointer = triFace ? this.upload(triFace) : 0;
		try {
			return this.exports.toon_mesh_new_ex(
				vertexPointer,
				vertices.length / 3,
				trianglePointer,
				triangles.length / 3,
				facePointer,
			);
		} finally {
			this.exports.toon_free(vertexPointer, vertices.byteLength);
			this.exports.toon_free(trianglePointer, triangles.byteLength);
			if (facePointer) this.exports.toon_free(facePointer, triFace!.byteLength);
		}
	}

	refit(handle: number, vertices: Float32Array): boolean {
		if (this.disposed || !handle) return false;
		const pointer = this.upload(vertices);
		try {
			return this.exports.toon_mesh_refit(handle, pointer) > 0;
		} finally {
			this.exports.toon_free(pointer, vertices.byteLength);
		}
	}

	raycast(handle: number, origin: Vec3, dir: Vec3, maxT = Infinity): EngineHit | null {
		if (this.disposed || !handle) return null;
		const t = this.exports.toon_mesh_raycast(
			handle,
			origin[0],
			origin[1],
			origin[2],
			dir[0],
			dir[1],
			dir[2],
			Number.isFinite(maxT) ? maxT : -1,
		);
		if (!(t >= 0)) return null;
		return { t, face: this.exports.toon_mesh_last_face(handle) };
	}

	verticesInSphere(handle: number, center: Vec3, radius: number): number[] {
		if (this.disposed || !handle) return [];
		const capacity = 4096;
		const pointer = this.exports.toon_alloc(capacity * 4);
		if (!pointer) return [];
		try {
			const count = this.exports.toon_mesh_vertices_in_sphere(
				handle,
				center[0],
				center[1],
				center[2],
				radius,
				pointer,
				capacity,
			);
			const used = Math.min(count, capacity);
			return Array.from(new Uint32Array(this.exports.memory.buffer, pointer, used));
		} finally {
			this.exports.toon_free(pointer, capacity * 4);
		}
	}

	/** Runs one brush step entirely inside Rust. */
	sculpt(handle: number, options: SculptOptions): DirtySpan {
		const empty: DirtySpan = { minVertex: -1, maxVertex: -1, minCorner: -1, maxCorner: -1 };
		if (this.disposed || !handle) return empty;
		const stroke = options.stroke ?? [0, 0, 0];
		const normal = options.hitNormal;
		const falloff = options.falloff === 'linear' ? 1 : options.falloff === 'hard' ? 2 : 0;
		this.exports.toon_mesh_sculpt(
			handle,
			SculptKind[options.kind],
			options.center[0],
			options.center[1],
			options.center[2],
			options.radius,
			options.strength,
			options.hardness ?? 0.5,
			options.inverted ? 1 : 0,
			falloff,
			options.pressure ?? 1,
			stroke[0],
			stroke[1],
			stroke[2],
			options.stroke ? 1 : 0,
			normal ? normal[0] : 0,
			normal ? normal[1] : 0,
			normal ? normal[2] : 0,
			normal ? 1 : 0,
		);
		return this.dirtySpan(handle);
	}

	dirtySpan(handle: number): DirtySpan {
		const min = this.exports.toon_mesh_dirty_min(handle);
		const max = this.exports.toon_mesh_dirty_max(handle);
		const minCorner = this.exports.toon_mesh_gpu_dirty_min(handle);
		const maxCorner = this.exports.toon_mesh_gpu_dirty_max(handle);
		return {
			minVertex: min === NONE ? -1 : Math.floor(min / 3),
			maxVertex: min === NONE ? -1 : Math.ceil((max + 1) / 3) - 1,
			minCorner: minCorner === NONE ? -1 : minCorner,
			maxCorner: minCorner === NONE ? -1 : maxCorner,
		};
	}

	clearDirty(handle: number): void {
		if (this.disposed || !handle) return;
		this.exports.toon_mesh_clear_dirty(handle);
	}

	/** Zero-copy view of the per-corner GPU position buffer. */
	gpuPositions(handle: number): Float32Array {
		const triangles = this.exports.toon_mesh_gpu_triangles(handle);
		return this.view(this.exports.toon_mesh_gpu_positions_ptr(handle), triangles * 9);
	}

	/** Zero-copy view of the per-corner GPU normal buffer. */
	gpuNormals(handle: number): Float32Array {
		const triangles = this.exports.toon_mesh_gpu_triangles(handle);
		return this.view(this.exports.toon_mesh_gpu_normals_ptr(handle), triangles * 9);
	}

	setMask(handle: number, mask: Float32Array): void {
		if (this.disposed || !handle || !mask.length) return;
		const pointer = this.upload(mask);
		try {
			this.exports.toon_mesh_set_mask(handle, pointer, mask.length);
		} finally {
			this.exports.toon_free(pointer, mask.byteLength);
		}
	}

	moveVertices(handle: number, indices: Uint32Array, delta: Vec3): number {
		if (this.disposed || !handle || !indices.length) return 0;
		const pointer = this.upload(indices);
		try {
			return this.exports.toon_mesh_move_vertices(handle, pointer, indices.length, delta[0], delta[1], delta[2]);
		} finally {
			this.exports.toon_free(pointer, indices.byteLength);
		}
	}

	extrude(handle: number, faceIds: Uint32Array, amount: number): number {
		if (this.disposed || !handle) return 0;
		const pointer = faceIds.length ? this.upload(faceIds) : 0;
		try {
			return this.exports.toon_mesh_extrude(handle, pointer, faceIds.length, amount);
		} finally {
			if (pointer) this.exports.toon_free(pointer, faceIds.byteLength);
		}
	}

	subdivide(handle: number, levels = 1): number {
		if (this.disposed || !handle) return 0;
		return this.exports.toon_mesh_subdivide(handle, levels);
	}

	cut(handle: number, origin: Vec3, normal: Vec3): number {
		if (this.disposed || !handle) return 0;
		return this.exports.toon_mesh_cut(handle, origin[0], origin[1], origin[2], normal[0], normal[1], normal[2]);
	}

	beginDelta(handle: number): number {
		if (this.disposed || !handle) return 0;
		return this.exports.toon_delta_begin(handle);
	}

	commitDelta(handle: number, id: number): number {
		if (this.disposed || !handle) return 0;
		return this.exports.toon_delta_commit(handle, id);
	}

	discardDelta(handle: number, id: number): void {
		if (this.disposed || !handle || !id) return;
		this.exports.toon_delta_discard(handle, id);
	}

	applyDelta(handle: number, id: number, forward: boolean): number {
		if (this.disposed || !handle) return 0;
		return this.exports.toon_delta_apply(handle, id, forward ? 1 : 0);
	}

	get undoDepth(): number {
		return 0;
	}

	deltaDepth(handle: number): { undo: number; redo: number } {
		if (this.disposed || !handle) return { undo: 0, redo: 0 };
		return {
			undo: this.exports.toon_delta_undo_depth(handle),
			redo: this.exports.toon_delta_redo_depth(handle),
		};
	}

	free(handle: number): void {
		if (this.disposed || !handle) return;
		this.exports.toon_mesh_free(handle);
	}

	dispose(): void {
		this.disposed = true;
	}
}

/** Flattens a polygon mesh into the triangle soup the engine indexes. */
export function triangleSoup(mesh: Mesh): { vertices: Float32Array; triangles: Uint32Array; triFace: Uint32Array } {
	let count = 0;
	for (const face of mesh.faces) count += Math.max(0, face.length - 2);
	const vertices = new Float32Array(mesh.vertices.length * 3);
	for (let i = 0; i < mesh.vertices.length; i++) {
		vertices[i * 3] = mesh.vertices[i][0];
		vertices[i * 3 + 1] = mesh.vertices[i][1];
		vertices[i * 3 + 2] = mesh.vertices[i][2];
	}
	const triangles = new Uint32Array(count * 3);
	const triFace = new Uint32Array(count);
	let at = 0;
	for (let f = 0; f < mesh.faces.length; f++) {
		const face = mesh.faces[f];
		for (let i = 1; i < face.length - 1; i++) {
			triangles[at * 3] = face[0];
			triangles[at * 3 + 1] = face[i];
			triangles[at * 3 + 2] = face[i + 1];
			triFace[at] = f;
			at++;
		}
	}
	return { vertices, triangles, triFace };
}
