//! Toon Studio 3D — Rust/WASM geometry engine.
//!
//! The module is a plain C ABI over WebAssembly linear memory.  It owns:
//!   * unique vertex / triangle buffers (zero-copy readable by JavaScript),
//!   * the expanded GPU mirror (positions + crease-aware normals),
//!   * a spatial BVH used by picking, sphere queries, sculpt brushes and the
//!     edit tools,
//!   * compact delta undo/redo stacks per mesh.
//!
//! Nothing in here allocates per brush step except the (amortised) dirty
//! scratch lists, and every mutation updates only the BVH leaves and normal
//! ranges that were actually touched.

#![allow(static_mut_refs)]

use std::alloc::{alloc, dealloc, Layout};
use std::collections::HashMap;

const EPS: f32 = 1e-6;
const LEAF_SIZE: u32 = 8;
const CREASE_COS: f32 = 0.55;
const NONE: u32 = u32::MAX;

// ---------------------------------------------------------------------------
// Allocation bridge
// ---------------------------------------------------------------------------

#[no_mangle]
pub extern "C" fn toon_abi_version() -> u32 {
    2
}

#[no_mangle]
pub extern "C" fn toon_alloc(size: usize) -> *mut u8 {
    let layout = Layout::from_size_align(size.max(1), 8).unwrap();
    unsafe { alloc(layout) }
}

#[no_mangle]
pub extern "C" fn toon_free(pointer: *mut u8, size: usize) {
    if pointer.is_null() {
        return;
    }
    let layout = Layout::from_size_align(size.max(1), 8).unwrap();
    unsafe { dealloc(pointer, layout) }
}

// ---------------------------------------------------------------------------
// Math helpers
// ---------------------------------------------------------------------------

#[inline]
fn dot(a: [f32; 3], b: [f32; 3]) -> f32 {
    a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
}

#[inline]
fn cross(a: [f32; 3], b: [f32; 3]) -> [f32; 3] {
    [
        a[1] * b[2] - a[2] * b[1],
        a[2] * b[0] - a[0] * b[2],
        a[0] * b[1] - a[1] * b[0],
    ]
}

#[inline]
fn length(a: [f32; 3]) -> f32 {
    (a[0] * a[0] + a[1] * a[1] + a[2] * a[2]).sqrt()
}

#[inline]
fn normalize(a: [f32; 3]) -> [f32; 3] {
    let l = length(a);
    if l <= EPS {
        [0.0, 1.0, 0.0]
    } else {
        [a[0] / l, a[1] / l, a[2] / l]
    }
}

#[inline]
fn clamp(value: f32, min: f32, max: f32) -> f32 {
    if value < min {
        min
    } else if value > max {
        max
    } else {
        value
    }
}

// ---------------------------------------------------------------------------
// Spatial BVH
// ---------------------------------------------------------------------------

#[derive(Clone, Copy)]
struct BvhNode {
    bounds: [f32; 6],
    left: u32,
    right: u32,
    parent: u32,
    start: u32,
    count: u32,
    leaf: u32,
}

impl BvhNode {
    fn empty() -> Self {
        BvhNode {
            bounds: [f32::INFINITY, f32::INFINITY, f32::INFINITY, f32::NEG_INFINITY, f32::NEG_INFINITY, f32::NEG_INFINITY],
            left: NONE,
            right: NONE,
            parent: NONE,
            start: 0,
            count: 0,
            leaf: 0,
        }
    }

    #[inline]
    fn extend(&mut self, b: &[f32; 6]) {
        self.bounds[0] = self.bounds[0].min(b[0]);
        self.bounds[1] = self.bounds[1].min(b[1]);
        self.bounds[2] = self.bounds[2].min(b[2]);
        self.bounds[3] = self.bounds[3].max(b[3]);
        self.bounds[4] = self.bounds[4].max(b[4]);
        self.bounds[5] = self.bounds[5].max(b[5]);
    }
}

#[derive(Default)]
struct Bvh {
    nodes: Vec<BvhNode>,
    order: Vec<u32>,
    tri_bounds: Vec<[f32; 6]>,
    tri_centroid: Vec<[f32; 3]>,
    tri_leaf: Vec<u32>,
}

fn tri_bounds(vertices: &[f32], triangles: &[u32], tri: u32) -> [f32; 6] {
    let base = tri as usize * 3;
    let a = triangles[base] as usize * 3;
    let b = triangles[base + 1] as usize * 3;
    let c = triangles[base + 2] as usize * 3;
    let ax = vertices[a];
    let ay = vertices[a + 1];
    let az = vertices[a + 2];
    let bx = vertices[b];
    let by = vertices[b + 1];
    let bz = vertices[b + 2];
    let cx = vertices[c];
    let cy = vertices[c + 1];
    let cz = vertices[c + 2];
    [
        ax.min(bx).min(cx),
        ay.min(by).min(cy),
        az.min(bz).min(cz),
        ax.max(bx).max(cx),
        ay.max(by).max(cy),
        az.max(bz).max(cz),
    ]
}

fn tri_centroid(bounds: &[f32; 6]) -> [f32; 3] {
    [
        (bounds[0] + bounds[3]) * 0.5,
        (bounds[1] + bounds[4]) * 0.5,
        (bounds[2] + bounds[5]) * 0.5,
    ]
}

fn build_node(
    nodes: &mut Vec<BvhNode>,
    order: &mut [u32],
    bounds: &[[f32; 6]],
    centroids: &[[f32; 3]],
    start: u32,
    count: u32,
    parent: u32,
) -> u32 {
    let index = nodes.len() as u32;
    let mut node = BvhNode {
        start,
        count,
        parent,
        ..BvhNode::empty()
    };
    for i in 0..count {
        node.extend(&bounds[order[(start + i) as usize] as usize]);
    }
    nodes.push(node);

    if count > LEAF_SIZE {
        let mut ext = [0.0f32; 3];
        let b = nodes[index as usize].bounds;
        ext[0] = b[3] - b[0];
        ext[1] = b[4] - b[1];
        ext[2] = b[5] - b[2];
        let axis = if ext[0] >= ext[1] && ext[0] >= ext[2] {
            0
        } else if ext[1] >= ext[2] {
            1
        } else {
            2
        };
        let slice = &mut order[start as usize..(start + count) as usize];
        slice.sort_unstable_by(|a, b| {
            centroids[*a as usize][axis]
                .partial_cmp(&centroids[*b as usize][axis])
                .unwrap_or(std::cmp::Ordering::Equal)
        });
        let mid = count / 2;
        let left = build_node(nodes, order, bounds, centroids, start, mid, index);
        let right = build_node(nodes, order, bounds, centroids, start + mid, count - mid, index);
        nodes[index as usize].left = left;
        nodes[index as usize].right = right;
        nodes[index as usize].leaf = 0;
    } else {
        nodes[index as usize].leaf = 1;
    }
    index
}

// ---------------------------------------------------------------------------
// Delta history
// ---------------------------------------------------------------------------

struct Delta {
    id: u32,
    entries: Vec<(u32, [f32; 3], [f32; 3])>,
}

struct DeltaBuilder {
    id: u32,
    before: Vec<(u32, [f32; 3])>,
    recorded: Vec<u8>,
}

static mut NEXT_DELTA_ID: u32 = 1;

fn next_delta_id() -> u32 {
    unsafe {
        let id = NEXT_DELTA_ID;
        NEXT_DELTA_ID = NEXT_DELTA_ID.wrapping_add(1).max(1);
        id
    }
}

// ---------------------------------------------------------------------------
// Mesh
// ---------------------------------------------------------------------------

struct Mesh {
    vertices: Vec<f32>,
    triangles: Vec<u32>,
    tri_face: Vec<u32>,
    normals: Vec<f32>,
    tri_normals: Vec<f32>,
    vert_tris: Vec<Vec<u32>>,
    vert_neighbors: Vec<Vec<u32>>,
    gpu_pos: Vec<f32>,
    gpu_norm: Vec<f32>,
    mask: Vec<f32>,
    smooth: bool,
    bvh: Bvh,
    topology_version: u32,
    dirty_min: u32,
    dirty_max: u32,
    gpu_dirty_min: u32,
    gpu_dirty_max: u32,
    undo: Vec<Delta>,
    redo: Vec<Delta>,
    active: Option<DeltaBuilder>,
    last_face: u32,
    stamp: Vec<u32>,
    stamp_gen: u32,
    tri_stamp: Vec<u32>,
    tri_gen: u32,
    normal_stamp: Vec<u32>,
    normal_gen: u32,
    candidates: Vec<u32>,
    cand_stamp: Vec<u32>,
    cand_gen: u32,
    stack: Vec<u32>,
    dirty_verts: Vec<u32>,
    dirty_tris: Vec<u32>,
    normal_verts: Vec<u32>,
}

impl Mesh {
    fn new(vertices: Vec<f32>, triangles: Vec<u32>, tri_face: Vec<u32>) -> Self {
        let mut mesh = Mesh {
            vertices,
            triangles,
            tri_face,
            normals: Vec::new(),
            tri_normals: Vec::new(),
            vert_tris: Vec::new(),
            vert_neighbors: Vec::new(),
            gpu_pos: Vec::new(),
            gpu_norm: Vec::new(),
            mask: Vec::new(),
            smooth: true,
            bvh: Bvh::default(),
            topology_version: 1,
            dirty_min: NONE,
            dirty_max: 0,
            gpu_dirty_min: NONE,
            gpu_dirty_max: 0,
            undo: Vec::new(),
            redo: Vec::new(),
            active: None,
            last_face: 0,
            stamp: Vec::new(),
            stamp_gen: 1,
            tri_stamp: Vec::new(),
            tri_gen: 1,
            normal_stamp: Vec::new(),
            normal_gen: 1,
            candidates: Vec::new(),
            cand_stamp: Vec::new(),
            cand_gen: 1,
            stack: Vec::with_capacity(64),
            dirty_verts: Vec::new(),
            dirty_tris: Vec::new(),
            normal_verts: Vec::new(),
        };
        mesh.rebuild_topology();
        mesh
    }

    #[inline]
    fn vertex_count(&self) -> usize {
        self.vertices.len() / 3
    }

    #[inline]
    fn triangle_count(&self) -> usize {
        self.triangles.len() / 3
    }

    #[inline]
    fn get_vertex(&self, index: u32) -> [f32; 3] {
        let base = index as usize * 3;
        [self.vertices[base], self.vertices[base + 1], self.vertices[base + 2]]
    }

    #[inline]
    fn set_vertex(&mut self, index: u32, value: [f32; 3]) {
        let base = index as usize * 3;
        self.vertices[base] = value[0];
        self.vertices[base + 1] = value[1];
        self.vertices[base + 2] = value[2];
    }

    #[inline]
    fn tri_normal(&self, tri: u32) -> [f32; 3] {
        let base = tri as usize * 3;
        [
            self.tri_normals[base],
            self.tri_normals[base + 1],
            self.tri_normals[base + 2],
        ]
    }

    fn rebuild_topology(&mut self) {
        let vcount = self.vertex_count();
        let tcount = self.triangle_count();

        self.normals = vec![0.0; vcount * 3];
        self.tri_normals = vec![0.0; tcount * 3];
        self.vert_tris = (0..vcount).map(|_| Vec::new()).collect();
        self.vert_neighbors = (0..vcount).map(|_| Vec::new()).collect();
        self.mask.resize(vcount, 0.0);
        self.stamp = vec![0; vcount];
        self.cand_stamp = vec![0; vcount];
        self.cand_gen = 1;
        self.tri_stamp = vec![0; tcount];
        self.normal_stamp = vec![0; vcount];
        self.stamp_gen = 1;
        self.tri_gen = 1;
        self.normal_gen = 1;

        for tri in 0..tcount as u32 {
            let base = tri as usize * 3;
            let a = self.triangles[base];
            let b = self.triangles[base + 1];
            let c = self.triangles[base + 2];
            self.vert_tris[a as usize].push(tri);
            self.vert_tris[b as usize].push(tri);
            self.vert_tris[c as usize].push(tri);

            for &(u, v) in &[(a, b), (b, c), (c, a)] {
                if !self.vert_neighbors[u as usize].contains(&v) {
                    self.vert_neighbors[u as usize].push(v);
                }
                if !self.vert_neighbors[v as usize].contains(&u) {
                    self.vert_neighbors[v as usize].push(u);
                }
            }
        }

        for tri in 0..tcount as u32 {
            self.recompute_tri_normal(tri);
        }
        for vertex in 0..vcount as u32 {
            self.recompute_vertex_normal(vertex);
        }

        self.gpu_pos = vec![0.0; tcount * 9];
        self.gpu_norm = vec![0.0; tcount * 9];
        self.rebuild_gpu_all();
        self.rebuild_bvh();
        self.topology_version = self.topology_version.wrapping_add(1).max(1);
        self.dirty_min = NONE;
        self.dirty_max = 0;
        self.gpu_dirty_min = NONE;
        self.gpu_dirty_max = 0;
    }

    fn rebuild_bvh(&mut self) {
        let tcount = self.triangle_count() as u32;
        let mut bvh = Bvh {
            nodes: Vec::with_capacity((tcount as usize).max(1) * 2),
            order: (0..tcount).collect(),
            tri_bounds: vec![[0.0; 6]; tcount as usize],
            tri_centroid: vec![[0.0; 3]; tcount as usize],
            tri_leaf: vec![0; tcount as usize],
        };
        for tri in 0..tcount {
            let bounds = tri_bounds(&self.vertices, &self.triangles, tri);
            bvh.tri_bounds[tri as usize] = bounds;
            bvh.tri_centroid[tri as usize] = tri_centroid(&bounds);
        }
        if tcount > 0 {
            build_node(
                &mut bvh.nodes,
                &mut bvh.order,
                &bvh.tri_bounds,
                &bvh.tri_centroid,
                0,
                tcount,
                NONE,
            );
            for (node_index, node) in bvh.nodes.iter().enumerate() {
                if node.leaf == 1 {
                    for i in 0..node.count {
                        let tri = bvh.order[(node.start + i) as usize];
                        bvh.tri_leaf[tri as usize] = node_index as u32;
                    }
                }
            }
        }
        self.bvh = bvh;
    }

    fn rebuild_gpu_all(&mut self) {
        let tcount = self.triangle_count();
        for tri in 0..tcount as u32 {
            self.update_gpu_triangle(tri);
        }
    }

    fn recompute_tri_normal(&mut self, tri: u32) {
        let base = tri as usize * 3;
        let a = self.get_vertex(self.triangles[base]);
        let b = self.get_vertex(self.triangles[base + 1]);
        let c = self.get_vertex(self.triangles[base + 2]);
        let n = normalize(cross(
            [b[0] - a[0], b[1] - a[1], b[2] - a[2]],
            [c[0] - a[0], c[1] - a[1], c[2] - a[2]],
        ));
        let target = tri as usize * 3;
        self.tri_normals[target] = n[0];
        self.tri_normals[target + 1] = n[1];
        self.tri_normals[target + 2] = n[2];
    }

    fn recompute_vertex_normal(&mut self, vertex: u32) {
        let mut sum = [0.0f32; 3];
        if (vertex as usize) < self.vert_tris.len() {
            for &tri in &self.vert_tris[vertex as usize] {
                let n = self.tri_normal(tri);
                sum[0] += n[0];
                sum[1] += n[1];
                sum[2] += n[2];
            }
        }
        let n = normalize(sum);
        let base = vertex as usize * 3;
        self.normals[base] = n[0];
        self.normals[base + 1] = n[1];
        self.normals[base + 2] = n[2];
    }

    fn corner_normal(&self, vertex: u32, tri: u32) -> [f32; 3] {
        let face_normal = self.tri_normal(tri);
        if !self.smooth {
            return face_normal;
        }
        let mut sum = [0.0f32; 3];
        let mut count = 0;
        if (vertex as usize) < self.vert_tris.len() {
            for &adjacent in &self.vert_tris[vertex as usize] {
                let n = self.tri_normal(adjacent);
                if dot(n, face_normal) >= CREASE_COS {
                    sum[0] += n[0];
                    sum[1] += n[1];
                    sum[2] += n[2];
                    count += 1;
                }
            }
        }
        if count == 0 {
            face_normal
        } else {
            normalize(sum)
        }
    }

    fn update_gpu_triangle(&mut self, tri: u32) {
        let base = tri as usize * 3;
        let gpu_base = tri as usize * 9;
        for corner in 0..3 {
            let vertex = self.triangles[base + corner];
            let p = self.get_vertex(vertex);
            let n = self.corner_normal(vertex, tri);
            let pbase = gpu_base + corner * 3;
            self.gpu_pos[pbase] = p[0];
            self.gpu_pos[pbase + 1] = p[1];
            self.gpu_pos[pbase + 2] = p[2];
            self.gpu_norm[pbase] = n[0];
            self.gpu_norm[pbase + 1] = n[1];
            self.gpu_norm[pbase + 2] = n[2];
        }
    }

    // ---- dirty tracking -------------------------------------------------

    fn begin_dirty(&mut self) {
        self.dirty_verts.clear();
        self.dirty_tris.clear();
        self.normal_verts.clear();
        self.stamp_gen = self.stamp_gen.wrapping_add(1);
        if self.stamp_gen == 0 {
            self.stamp.fill(0);
            self.stamp_gen = 2;
        }
        self.dirty_min = NONE;
        self.dirty_max = 0;
        self.gpu_dirty_min = NONE;
        self.gpu_dirty_max = 0;
        self.tri_gen = self.tri_gen.wrapping_add(1);
        if self.tri_gen == 0 {
            self.tri_stamp.fill(0);
            self.tri_gen = 2;
        }
        self.normal_gen = self.normal_gen.wrapping_add(1);
        if self.normal_gen == 0 {
            self.normal_stamp.fill(0);
            self.normal_gen = 2;
        }
    }

    fn mark_vertex(&mut self, vertex: u32) {
        if (vertex as usize) >= self.stamp.len() {
            return;
        }
        if self.stamp[vertex as usize] == self.stamp_gen {
            return;
        }
        self.stamp[vertex as usize] = self.stamp_gen;
        self.dirty_verts.push(vertex);
        let base = vertex as usize * 3;
        if self.dirty_min == NONE || vertex < self.dirty_min {
            self.dirty_min = vertex;
        }
        if base as u32 + 2 > self.dirty_max {
            self.dirty_max = base as u32 + 2;
        }
        let triangles = self.vert_tris[vertex as usize].as_ptr();
        let count = self.vert_tris[vertex as usize].len();
        for i in 0..count {
            let tri = unsafe { *triangles.add(i) };
            self.mark_triangle(tri);
        }
    }

    fn mark_triangle(&mut self, tri: u32) {
        if (tri as usize) >= self.tri_stamp.len() {
            return;
        }
        if self.tri_stamp[tri as usize] == self.tri_gen {
            return;
        }
        self.tri_stamp[tri as usize] = self.tri_gen;
        self.dirty_tris.push(tri);
        let corner = tri * 3;
        if self.gpu_dirty_min == NONE || corner < self.gpu_dirty_min {
            self.gpu_dirty_min = corner;
        }
        if corner + 2 > self.gpu_dirty_max {
            self.gpu_dirty_max = corner + 2;
        }
    }

    fn record_before(&mut self, vertex: u32) {
        if self.active.is_none() {
            return;
        }
        let base = vertex as usize * 3;
        let value = [self.vertices[base], self.vertices[base + 1], self.vertices[base + 2]];
        let builder = self.active.as_mut().unwrap();
        if (vertex as usize) < builder.recorded.len() && builder.recorded[vertex as usize] == 0 {
            builder.recorded[vertex as usize] = 1;
            builder.before.push((vertex, value));
        }
    }

    fn finish_dirty(&mut self) {
        let tris = std::mem::take(&mut self.dirty_tris);
        for &tri in &tris {
            self.recompute_tri_normal(tri);
        }

        // Only vertices of modified triangles need their smooth brush normal
        // refreshed; collect them without touching the rest of the mesh.
        let mut normal_vertices = std::mem::take(&mut self.normal_verts);
        for &tri in &tris {
            let base = tri as usize * 3;
            for corner in 0..3 {
                let vertex = self.triangles[base + corner];
                let index = vertex as usize;
                if index < self.normal_stamp.len() && self.normal_stamp[index] != self.normal_gen {
                    self.normal_stamp[index] = self.normal_gen;
                    normal_vertices.push(vertex);
                }
            }
        }

        for &tri in &tris {
            self.update_gpu_triangle(tri);
        }
        for &vertex in &normal_vertices {
            self.recompute_vertex_normal(vertex);
        }

        if !tris.is_empty() {
            for &tri in &tris {
                self.bvh.tri_bounds[tri as usize] = tri_bounds(&self.vertices, &self.triangles, tri);
            }
            let mut parents: Vec<u32> = Vec::with_capacity(tris.len() * 4);
            for &tri in &tris {
                if let Some(&leaf) = self.bvh.tri_leaf.get(tri as usize) {
                    let mut node = leaf;
                    while node != NONE {
                        if !parents.contains(&node) {
                            parents.push(node);
                        }
                        node = self.bvh.nodes[node as usize].parent;
                    }
                }
            }
            parents.sort_unstable();
            // Refit deepest nodes first so parents see fresh child bounds.
            parents.sort_unstable_by(|a, b| b.cmp(a));
            for &node_index in &parents {
                let node = self.bvh.nodes[node_index as usize];
                let mut bounds = BvhNode::empty().bounds;
                if node.leaf == 1 {
                    for i in 0..node.count {
                        let tri = self.bvh.order[(node.start + i) as usize];
                        let b = &self.bvh.tri_bounds[tri as usize];
                        bounds[0] = bounds[0].min(b[0]);
                        bounds[1] = bounds[1].min(b[1]);
                        bounds[2] = bounds[2].min(b[2]);
                        bounds[3] = bounds[3].max(b[3]);
                        bounds[4] = bounds[4].max(b[4]);
                        bounds[5] = bounds[5].max(b[5]);
                    }
                } else {
                    let lb = self.bvh.nodes[node.left as usize].bounds;
                    let rb = self.bvh.nodes[node.right as usize].bounds;
                    bounds = [
                        lb[0].min(rb[0]),
                        lb[1].min(rb[1]),
                        lb[2].min(rb[2]),
                        lb[3].max(rb[3]),
                        lb[4].max(rb[4]),
                        lb[5].max(rb[5]),
                    ];
                }
                self.bvh.nodes[node_index as usize].bounds = bounds;
            }
        }

        self.dirty_tris = tris;
        self.normal_verts = normal_vertices;
    }

    // ---- queries --------------------------------------------------------

    fn collect_vertices_in_sphere(&mut self, center: [f32; 3], radius: f32) {
        self.candidates.clear();
        let r2 = radius * radius;
        self.cand_gen = self.cand_gen.wrapping_add(1);
        if self.cand_gen == 0 {
            self.cand_stamp.fill(0);
            self.cand_gen = 2;
        }
        if self.bvh.nodes.is_empty() {
            for vertex in 0..self.vertex_count() as u32 {
                let p = self.get_vertex(vertex);
                let dx = p[0] - center[0];
                let dy = p[1] - center[1];
                let dz = p[2] - center[2];
                if dx * dx + dy * dy + dz * dz <= r2 && self.cand_stamp[vertex as usize] != self.cand_gen {
                    self.cand_stamp[vertex as usize] = self.cand_gen;
                    self.candidates.push(vertex);
                }
            }
            return;
        }
        let mut stack = std::mem::take(&mut self.stack);
        stack.clear();
        stack.push(0);
        while let Some(node_index) = stack.pop() {
            let node = self.bvh.nodes[node_index as usize];
            if !sphere_aabb(center, radius, &node.bounds) {
                continue;
            }
            if node.leaf == 1 {
                for i in 0..node.count {
                    let tri = self.bvh.order[(node.start + i) as usize];
                    let base = tri as usize * 3;
                    for corner in 0..3 {
                        let vertex = self.triangles[base + corner];
                        let index = vertex as usize;
                        if self.cand_stamp[index] == self.cand_gen {
                            continue;
                        }
                        let p = self.get_vertex(vertex);
                        let dx = p[0] - center[0];
                        let dy = p[1] - center[1];
                        let dz = p[2] - center[2];
                        if dx * dx + dy * dy + dz * dz <= r2 {
                            self.cand_stamp[index] = self.cand_gen;
                            self.candidates.push(vertex);
                        }
                    }
                }
            } else {
                stack.push(node.left);
                stack.push(node.right);
            }
        }
        self.stack = stack;
    }

    fn raycast(&mut self, origin: [f32; 3], direction: [f32; 3], max_t: f32) -> f32 {
        if self.bvh.nodes.is_empty() {
            return -1.0;
        }
        let inv = [
            1.0 / if direction[0].abs() < EPS { EPS.copysign(direction[0]) } else { direction[0] },
            1.0 / if direction[1].abs() < EPS { EPS.copysign(direction[1]) } else { direction[1] },
            1.0 / if direction[2].abs() < EPS { EPS.copysign(direction[2]) } else { direction[2] },
        ];
        let mut best = if max_t > 0.0 { max_t } else { f32::INFINITY };
        let mut best_face = NONE;
        let mut stack = std::mem::take(&mut self.stack);
        stack.clear();
        stack.push(0);
        while let Some(node_index) = stack.pop() {
            let node = self.bvh.nodes[node_index as usize];
            if !ray_aabb(origin, inv, best, &node.bounds) {
                continue;
            }
            if node.leaf == 1 {
                for i in 0..node.count {
                    let tri = self.bvh.order[(node.start + i) as usize];
                    if let Some(t) = self.ray_triangle(origin, direction, tri) {
                        if t >= 0.0 && t < best {
                            best = t;
                            best_face = tri;
                        }
                    }
                }
            } else {
                stack.push(node.left);
                stack.push(node.right);
            }
        }
        self.stack = stack;
        if best_face == NONE {
            self.last_face = 0;
            -1.0
        } else {
            self.last_face = *self.tri_face.get(best_face as usize).unwrap_or(&best_face);
            best
        }
    }

    fn ray_triangle(&self, origin: [f32; 3], direction: [f32; 3], tri: u32) -> Option<f32> {
        let base = tri as usize * 3;
        let a = self.get_vertex(self.triangles[base]);
        let b = self.get_vertex(self.triangles[base + 1]);
        let c = self.get_vertex(self.triangles[base + 2]);
        let e1 = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
        let e2 = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
        let p = cross(direction, e2);
        let det = dot(e1, p);
        if det.abs() < EPS {
            return None;
        }
        let inv = 1.0 / det;
        let tvec = [origin[0] - a[0], origin[1] - a[1], origin[2] - a[2]];
        let u = dot(tvec, p) * inv;
        if !(-EPS..=1.0 + EPS).contains(&u) {
            return None;
        }
        let q = cross(tvec, e1);
        let v = dot(direction, q) * inv;
        if v < -EPS || u + v > 1.0 + EPS {
            return None;
        }
        let t = dot(e2, q) * inv;
        if t > EPS {
            Some(t)
        } else {
            None
        }
    }

    // ---- brushes --------------------------------------------------------

    fn sculpt(
        &mut self,
        kind: u32,
        center: [f32; 3],
        radius: f32,
        strength: f32,
        hardness: f32,
        inverted: bool,
        falloff_type: u32,
        pressure: f32,
        stroke: [f32; 3],
        hit_normal: [f32; 3],
        has_stroke: bool,
        has_normal: bool,
    ) -> u32 {
        if radius <= 0.0 || self.vertex_count() == 0 {
            return 0;
        }
        self.begin_dirty();
        self.collect_vertices_in_sphere(center, radius);
        let candidates = std::mem::take(&mut self.candidates);
        let sign = if inverted { -1.0 } else { 1.0 };
        let eff = strength * clamp(pressure, 0.05, 2.0);
        let r2 = radius * radius;
        let inv_radius = 1.0 / radius;
        let mut affected = 0u32;

        for &vertex in &candidates {
            let p = self.get_vertex(vertex);
            let dx = p[0] - center[0];
            let dy = p[1] - center[1];
            let dz = p[2] - center[2];
            let d2 = dx * dx + dy * dy + dz * dz;
            if d2 > r2 {
                continue;
            }
            let index = vertex as usize;
            let mask_value = self.mask.get(index).copied().unwrap_or(0.0);
            let unmasked = (1.0 - mask_value).max(0.0);
            if unmasked <= 1e-4 {
                continue;
            }
            let dist = d2.sqrt();
            let t = 1.0 - dist * inv_radius;
            let falloff = match falloff_type {
                1 => t,
                2 => {
                    if dist < 0.85 * radius {
                        1.0
                    } else {
                        6.6 * (1.0 - dist * inv_radius)
                    }
                }
                _ => {
                    let cosine = 0.5 * (1.0 + ((1.0 - t) * std::f32::consts::PI).cos());
                    let exponent = (2.2 * (1.0 - hardness) + 0.3).max(0.1);
                    cosine.powf(exponent)
                }
            };
            let amount = falloff * eff * unmasked;
            if amount <= 0.0 {
                continue;
            }
            let normal = if index * 3 + 2 < self.normals.len() {
                let base = index * 3;
                [self.normals[base], self.normals[base + 1], self.normals[base + 2]]
            } else {
                [0.0, 1.0, 0.0]
            };
            let displaced = match kind {
                0 => {
                    let d = 0.12 * amount * sign;
                    [p[0] + normal[0] * d, p[1] + normal[1] * d, p[2] + normal[2] * d]
                }
                1 => {
                    let n = if has_normal { hit_normal } else { normal };
                    let plane = (0.14 * sign * eff * falloff - (dx * n[0] + dy * n[1] + dz * n[2]))
                        * (0.85 * amount).min(1.0);
                    [p[0] + n[0] * plane, p[1] + n[1] * plane, p[2] + n[2] * plane]
                }
                2 => {
                    let neighbors = &self.vert_neighbors[index];
                    if neighbors.is_empty() {
                        continue;
                    }
                    let mut ax = 0.0;
                    let mut ay = 0.0;
                    let mut az = 0.0;
                    for &neighbor in neighbors {
                        let q = self.get_vertex(neighbor);
                        ax += q[0];
                        ay += q[1];
                        az += q[2];
                    }
                    let inv = 1.0 / neighbors.len() as f32;
                    let k = amount.min(1.0);
                    [
                        p[0] + (ax * inv - p[0]) * k,
                        p[1] + (ay * inv - p[1]) * k,
                        p[2] + (az * inv - p[2]) * k,
                    ]
                }
                3 => {
                    let d = 0.15 * amount * sign;
                    [p[0] + normal[0] * d, p[1] + normal[1] * d, p[2] + normal[2] * d]
                }
                4 => [p[0] + stroke[0] * amount, p[1] + stroke[1] * amount, p[2] + stroke[2] * amount],
                5 => {
                    let sv = if has_stroke { stroke } else { [0.0, 0.0, 0.0] };
                    [
                        p[0] + sv[0] * amount * 1.35,
                        p[1] + sv[1] * amount * 1.35,
                        p[2] + sv[2] * amount * 1.35,
                    ]
                }
                6 => {
                    let k = (0.8 * amount).min(0.7) * sign;
                    [p[0] - dx * k, p[1] - dy * k, p[2] - dz * k]
                }
                7 => {
                    let pinch = (0.7 * amount).min(0.65);
                    let indent = 0.12 * amount * if inverted { 1.0 } else { -1.0 };
                    [
                        p[0] - dx * pinch + normal[0] * indent,
                        p[1] - dy * pinch + normal[1] * indent,
                        p[2] - dz * pinch + normal[2] * indent,
                    ]
                }
                8 => {
                    let n = if has_normal { hit_normal } else { normal };
                    let distance = (dx * n[0] + dy * n[1] + dz * n[2]) * amount.min(1.0);
                    [p[0] - n[0] * distance, p[1] - n[1] * distance, p[2] - n[2] * distance]
                }
                9 => {
                    let n = if has_normal { hit_normal } else { normal };
                    let distance = dx * n[0] + dy * n[1] + dz * n[2];
                    if sign > 0.0 && distance < 0.0 {
                        let k = distance * amount.min(1.0);
                        [p[0] - n[0] * k, p[1] - n[1] * k, p[2] - n[2] * k]
                    } else if sign < 0.0 && distance < 0.0 {
                        let k = distance.abs() * (0.5 * amount).min(0.5);
                        [p[0] - n[0] * k, p[1] - n[1] * k, p[2] - n[2] * k]
                    } else {
                        p
                    }
                }
                10 => {
                    let next = clamp(mask_value + t * t * eff * sign, 0.0, 1.0);
                    self.mask[index] = next;
                    affected += 1;
                    continue;
                }
                11 => {
                    // Local relax: removes high-frequency detail inside the brush.
                    let neighbors = &self.vert_neighbors[index];
                    if neighbors.is_empty() {
                        continue;
                    }
                    let mut ax = 0.0;
                    let mut ay = 0.0;
                    let mut az = 0.0;
                    for &neighbor in neighbors {
                        let q = self.get_vertex(neighbor);
                        ax += q[0];
                        ay += q[1];
                        az += q[2];
                    }
                    let inv = 1.0 / neighbors.len() as f32;
                    let k = (amount * 0.55).min(1.0);
                    [
                        p[0] + (ax * inv - p[0]) * k,
                        p[1] + (ay * inv - p[1]) * k,
                        p[2] + (az * inv - p[2]) * k,
                    ]
                }
                _ => p,
            };
            if displaced[0] != p[0] || displaced[1] != p[1] || displaced[2] != p[2] {
                self.record_before(vertex);
                self.set_vertex(vertex, displaced);
                self.mark_vertex(vertex);
                affected += 1;
            }
        }

        self.candidates = candidates;
        if affected > 0 {
            self.finish_dirty();
        }
        affected
    }

    fn apply_vertex_values(&mut self, values: &[(u32, [f32; 3])]) {
        self.begin_dirty();
        for &(vertex, value) in values {
            if (vertex as usize) < self.vertex_count() {
                self.set_vertex(vertex, value);
                self.mark_vertex(vertex);
            }
        }
        self.finish_dirty();
    }

    fn begin_delta(&mut self) -> u32 {
        if let Some(builder) = &self.active {
            return builder.id;
        }
        let id = next_delta_id();
        self.active = Some(DeltaBuilder {
            id,
            before: Vec::new(),
            recorded: vec![0; self.vertex_count()],
        });
        id
    }

    fn commit_delta(&mut self, id: u32) -> u32 {
        let builder = match self.active.take() {
            Some(builder) if builder.id == id => builder,
            other => {
                self.active = other;
                return 0;
            }
        };
        let mut entries = Vec::with_capacity(builder.before.len());
        for (vertex, before) in builder.before {
            let after = self.get_vertex(vertex);
            if before != after {
                entries.push((vertex, before, after));
            }
        }
        if entries.is_empty() {
            return 0;
        }
        let count = entries.len() as u32;
        self.undo.push(Delta { id, entries });
        if self.undo.len() > 96 {
            self.undo.remove(0);
        }
        self.redo.clear();
        count
    }

    fn discard_delta(&mut self, id: u32) {
        if let Some(builder) = &self.active {
            if builder.id == id {
                self.active = None;
            }
        }
    }

    fn apply_delta(&mut self, id: u32, forward: bool) -> u32 {
        let mut source = std::mem::take(if forward { &mut self.redo } else { &mut self.undo });
        let position = match source.iter().position(|delta| delta.id == id) {
            Some(position) => position,
            None => {
                if forward {
                    self.redo = source;
                } else {
                    self.undo = source;
                }
                return 0;
            }
        };
        let delta = source.remove(position);
        let mut values: Vec<(u32, [f32; 3])> = Vec::with_capacity(delta.entries.len());
        for (vertex, before, after) in &delta.entries {
            values.push((*vertex, if forward { *after } else { *before }));
        }
        self.apply_vertex_values(&values);
        let count = delta.entries.len() as u32;
        if forward {
            self.redo = source;
            self.undo.push(delta);
        } else {
            self.undo = source;
            self.redo.push(delta);
        }
        count
    }

    // ---- topology edits ------------------------------------------------

    fn move_vertices(&mut self, indices: &[u32], delta: [f32; 3]) -> u32 {
        self.begin_dirty();
        let mut count = 0;
        for &vertex in indices {
            if (vertex as usize) >= self.vertex_count() {
                continue;
            }
            let p = self.get_vertex(vertex);
            self.record_before(vertex);
            self.set_vertex(vertex, [p[0] + delta[0], p[1] + delta[1], p[2] + delta[2]]);
            self.mark_vertex(vertex);
            count += 1;
        }
        if count > 0 {
            self.finish_dirty();
        }
        count
    }

    fn extrude_faces(&mut self, face_ids: &[u32], amount: f32) -> u32 {
        if self.triangle_count() == 0 {
            return 0;
        }
        let face_set: std::collections::HashSet<u32> = face_ids.iter().copied().collect();
        let mut new_vertices = self.vertices.clone();
        let mut new_triangles = self.triangles.clone();
        let mut new_faces = self.tri_face.clone();
        let mut created = 0;
        for tri in 0..self.triangle_count() as u32 {
            let face = self.tri_face.get(tri as usize).copied().unwrap_or(tri);
            if !face_set.is_empty() && !face_set.contains(&face) {
                continue;
            }
            let base = tri as usize * 3;
            let ia = self.triangles[base];
            let ib = self.triangles[base + 1];
            let ic = self.triangles[base + 2];
            let a = self.get_vertex(ia);
            let b = self.get_vertex(ib);
            let c = self.get_vertex(ic);
            let normal = normalize(cross(
                [b[0] - a[0], b[1] - a[1], b[2] - a[2]],
                [c[0] - a[0], c[1] - a[1], c[2] - a[2]],
            ));
            let offset = [normal[0] * amount, normal[1] * amount, normal[2] * amount];
            let na = (new_vertices.len() / 3) as u32;
            new_vertices.extend_from_slice(&[a[0] + offset[0], a[1] + offset[1], a[2] + offset[2]]);
            let nb = (new_vertices.len() / 3) as u32;
            new_vertices.extend_from_slice(&[b[0] + offset[0], b[1] + offset[1], b[2] + offset[2]]);
            let nc = (new_vertices.len() / 3) as u32;
            new_vertices.extend_from_slice(&[c[0] + offset[0], c[1] + offset[1], c[2] + offset[2]]);
            // Cap.
            new_triangles.extend_from_slice(&[na, nb, nc]);
            new_faces.push(face);
            // Side walls.
            for &(p0, p1, n0, n1) in &[(ia, ib, na, nb), (ib, ic, nb, nc), (ic, ia, nc, na)] {
                new_triangles.extend_from_slice(&[p0, p1, n1]);
                new_faces.push(face);
                new_triangles.extend_from_slice(&[p0, n1, n0]);
                new_faces.push(face);
            }
            created += 1;
        }
        if created == 0 {
            return 0;
        }
        self.vertices = new_vertices;
        self.triangles = new_triangles;
        self.tri_face = new_faces;
        self.active = None;
        self.undo.clear();
        self.redo.clear();
        self.rebuild_topology();
        created
    }

    fn subdivide(&mut self, levels: u32) -> u32 {
        let rounds = levels.clamp(1, 3);
        for _ in 0..rounds {
            let mut vertices = self.vertices.clone();
            let mut triangles: Vec<u32> = Vec::with_capacity(self.triangles.len() * 4);
            let mut faces: Vec<u32> = Vec::with_capacity(self.tri_face.len() * 4);
            let mut mids: HashMap<(u32, u32), u32> = HashMap::new();
            for tri in 0..self.triangle_count() {
                let base = tri * 3;
                let a = self.triangles[base];
                let b = self.triangles[base + 1];
                let c = self.triangles[base + 2];
                let face = self.tri_face.get(tri).copied().unwrap_or(tri as u32);
                let mut midpoint = |u: u32, v: u32, vertices: &mut Vec<f32>| -> u32 {
                    let key = if u < v { (u, v) } else { (v, u) };
                    if let Some(&index) = mids.get(&key) {
                        return index;
                    }
                    let p = self.get_vertex(u);
                    let q = self.get_vertex(v);
                    let index = (vertices.len() / 3) as u32;
                    vertices.extend_from_slice(&[
                        (p[0] + q[0]) * 0.5,
                        (p[1] + q[1]) * 0.5,
                        (p[2] + q[2]) * 0.5,
                    ]);
                    mids.insert(key, index);
                    index
                };
                let ab = midpoint(a, b, &mut vertices);
                let bc = midpoint(b, c, &mut vertices);
                let ca = midpoint(c, a, &mut vertices);
                for &[x, y, z] in &[
                    [a, ab, ca],
                    [ab, b, bc],
                    [ca, bc, c],
                    [ab, bc, ca],
                ] {
                    triangles.extend_from_slice(&[x, y, z]);
                    faces.push(face);
                }
            }
            self.vertices = vertices;
            self.triangles = triangles;
            self.tri_face = faces;
        }
        self.active = None;
        self.undo.clear();
        self.redo.clear();
        self.rebuild_topology();
        rounds
    }

    fn cut_plane(&mut self, origin: [f32; 3], normal: [f32; 3]) -> u32 {
        let normal = normalize(normal);
        let mut vertices = self.vertices.clone();
        let mut triangles: Vec<u32> = Vec::with_capacity(self.triangles.len() * 2);
        let mut faces: Vec<u32> = Vec::with_capacity(self.tri_face.len() * 2);
        let mut edge_vertices: HashMap<(u32, u32), u32> = HashMap::new();
        let distance = |p: [f32; 3]| -> f32 {
            (p[0] - origin[0]) * normal[0]
                + (p[1] - origin[1]) * normal[1]
                + (p[2] - origin[2]) * normal[2]
        };
        for tri in 0..self.triangle_count() {
            let base = tri * 3;
            let ids = [self.triangles[base], self.triangles[base + 1], self.triangles[base + 2]];
            let face = self.tri_face.get(tri).copied().unwrap_or(tri as u32);
            let points = [self.get_vertex(ids[0]), self.get_vertex(ids[1]), self.get_vertex(ids[2])];
            let dist = [distance(points[0]), distance(points[1]), distance(points[2])];
            let inside = [dist[0] >= -EPS, dist[1] >= -EPS, dist[2] >= -EPS];
            let inside_count = inside.iter().filter(|&&v| v).count();
            if inside_count == 0 {
                continue;
            }
            if inside_count == 3 {
                triangles.extend_from_slice(&ids);
                faces.push(face);
                continue;
            }
            // Clip the triangle against the plane, then fan-triangulate.
            let mut polygon: Vec<u32> = Vec::with_capacity(4);
            for corner in 0..3 {
                let next = (corner + 1) % 3;
                let d0 = dist[corner];
                let d1 = dist[next];
                if inside[corner] {
                    polygon.push(ids[corner]);
                }
                if (d0 >= -EPS && d1 < -EPS) || (d0 < -EPS && d1 >= -EPS) {
                    let u = ids[corner];
                    let v = ids[next];
                    let key = if u < v { (u, v) } else { (v, u) };
                    let index = if let Some(&index) = edge_vertices.get(&key) {
                        index
                    } else {
                        let t = d0 / (d0 - d1);
                        let p = points[corner];
                        let q = points[next];
                        let index = (vertices.len() / 3) as u32;
                        vertices.extend_from_slice(&[
                            p[0] + (q[0] - p[0]) * t,
                            p[1] + (q[1] - p[1]) * t,
                            p[2] + (q[2] - p[2]) * t,
                        ]);
                        edge_vertices.insert(key, index);
                        index
                    };
                    polygon.push(index);
                }
            }
            for i in 1..polygon.len().saturating_sub(1) {
                triangles.extend_from_slice(&[polygon[0], polygon[i], polygon[i + 1]]);
                faces.push(face);
            }
        }
        if triangles.is_empty() {
            return 0;
        }
        let created = (triangles.len() / 3) as u32;
        self.vertices = vertices;
        self.triangles = triangles;
        self.tri_face = faces;
        self.active = None;
        self.undo.clear();
        self.redo.clear();
        self.rebuild_topology();
        created
    }

    fn refit_all(&mut self, vertices: &[f32]) -> u32 {
        if vertices.len() != self.vertices.len() {
            return 0;
        }
        self.vertices.copy_from_slice(vertices);
        for tri in 0..self.triangle_count() as u32 {
            self.recompute_tri_normal(tri);
        }
        for vertex in 0..self.vertex_count() as u32 {
            self.recompute_vertex_normal(vertex);
        }
        self.rebuild_gpu_all();
        self.rebuild_bvh();
        self.dirty_min = 0;
        self.dirty_max = (self.vertices.len() as u32).saturating_sub(1);
        self.gpu_dirty_min = 0;
        self.gpu_dirty_max = (self.gpu_pos.len() as u32).saturating_sub(1);
        1
    }
}

// ---------------------------------------------------------------------------
// Global mesh table
// ---------------------------------------------------------------------------

static mut MESHES: Vec<Option<Mesh>> = Vec::new();

fn mesh_table() -> &'static mut Vec<Option<Mesh>> {
    unsafe { &mut MESHES }
}

fn mesh_at(handle: u32) -> Option<&'static mut Mesh> {
    if handle == 0 {
        return None;
    }
    mesh_table()
        .get_mut(handle as usize - 1)
        .and_then(|slot| slot.as_mut())
}

fn mesh_at_ref(handle: u32) -> Option<&'static Mesh> {
    if handle == 0 {
        return None;
    }
    mesh_table()
        .get(handle as usize - 1)
        .and_then(|slot| slot.as_ref())
}

#[inline]
fn sphere_aabb(center: [f32; 3], radius: f32, bounds: &[f32; 6]) -> bool {
    let x = center[0].clamp(bounds[0], bounds[3]);
    let y = center[1].clamp(bounds[1], bounds[4]);
    let z = center[2].clamp(bounds[2], bounds[5]);
    let dx = x - center[0];
    let dy = y - center[1];
    let dz = z - center[2];
    dx * dx + dy * dy + dz * dz <= radius * radius
}

#[inline]
fn ray_aabb(origin: [f32; 3], inv: [f32; 3], max_t: f32, bounds: &[f32; 6]) -> bool {
    let mut tmin = 0.0f32;
    let mut tmax = max_t;
    for axis in 0..3 {
        let t1 = (bounds[axis] - origin[axis]) * inv[axis];
        let t2 = (bounds[axis + 3] - origin[axis]) * inv[axis];
        let near = t1.min(t2);
        let far = t1.max(t2);
        tmin = tmin.max(near);
        tmax = tmax.min(far);
        if tmin > tmax {
            return false;
        }
    }
    true
}

// ---------------------------------------------------------------------------
// C ABI — mesh lifecycle
// ---------------------------------------------------------------------------

#[no_mangle]
pub extern "C" fn toon_mesh_new(
    vertices: *const f32,
    vertex_count: u32,
    triangles: *const u32,
    triangle_count: u32,
) -> u32 {
    toon_mesh_new_ex(
        vertices,
        vertex_count,
        triangles,
        triangle_count,
        core::ptr::null(),
    )
}

#[no_mangle]
pub extern "C" fn toon_mesh_new_ex(
    vertices: *const f32,
    vertex_count: u32,
    triangles: *const u32,
    triangle_count: u32,
    tri_face: *const u32,
) -> u32 {
    if vertices.is_null() || triangles.is_null() {
        return 0;
    }
    let v = unsafe { std::slice::from_raw_parts(vertices, vertex_count as usize * 3) }.to_vec();
    let t = unsafe { std::slice::from_raw_parts(triangles, triangle_count as usize * 3) }.to_vec();
    let f = if tri_face.is_null() {
        (0..triangle_count).collect()
    } else {
        unsafe { std::slice::from_raw_parts(tri_face, triangle_count as usize) }.to_vec()
    };
    let mesh = Mesh::new(v, t, f);
    let table = mesh_table();
    table.push(Some(mesh));
    table.len() as u32
}

#[no_mangle]
pub extern "C" fn toon_mesh_free(handle: u32) -> u32 {
    if handle == 0 {
        return 0;
    }
    if let Some(slot) = mesh_table().get_mut(handle as usize - 1) {
        *slot = None;
        1
    } else {
        0
    }
}

#[no_mangle]
pub extern "C" fn toon_mesh_triangles(handle: u32) -> u32 {
    mesh_at_ref(handle).map(|m| m.triangle_count() as u32).unwrap_or(0)
}

#[no_mangle]
pub extern "C" fn toon_mesh_vertex_count(handle: u32) -> u32 {
    mesh_at_ref(handle).map(|m| m.vertex_count() as u32).unwrap_or(0)
}

#[no_mangle]
pub extern "C" fn toon_mesh_topology_version(handle: u32) -> u32 {
    mesh_at_ref(handle).map(|m| m.topology_version).unwrap_or(0)
}

#[no_mangle]
pub extern "C" fn toon_mesh_set_smooth(handle: u32, smooth: u32) -> u32 {
    if let Some(mesh) = mesh_at(handle) {
        let next = smooth != 0;
        if mesh.smooth != next {
            mesh.smooth = next;
            mesh.rebuild_topology();
        }
        1
    } else {
        0
    }
}

#[no_mangle]
pub extern "C" fn toon_mesh_refit(handle: u32, vertices: *const f32) -> u32 {
    if vertices.is_null() {
        return 0;
    }
    let count = mesh_at_ref(handle).map(|m| m.vertex_count()).unwrap_or(0);
    if count == 0 {
        return 0;
    }
    let values = unsafe { std::slice::from_raw_parts(vertices, count * 3) };
    mesh_at(handle).map(|m| m.refit_all(values)).unwrap_or(0)
}

// ---------------------------------------------------------------------------
// C ABI — zero-copy buffers + dirty spans
// ---------------------------------------------------------------------------

#[no_mangle]
pub extern "C" fn toon_mesh_vertices_ptr(handle: u32) -> u32 {
    mesh_at_ref(handle).map(|m| m.vertices.as_ptr() as u32).unwrap_or(0)
}

#[no_mangle]
pub extern "C" fn toon_mesh_normals_ptr(handle: u32) -> u32 {
    mesh_at_ref(handle).map(|m| m.normals.as_ptr() as u32).unwrap_or(0)
}

#[no_mangle]
pub extern "C" fn toon_mesh_gpu_positions_ptr(handle: u32) -> u32 {
    mesh_at_ref(handle).map(|m| m.gpu_pos.as_ptr() as u32).unwrap_or(0)
}

#[no_mangle]
pub extern "C" fn toon_mesh_gpu_normals_ptr(handle: u32) -> u32 {
    mesh_at_ref(handle).map(|m| m.gpu_norm.as_ptr() as u32).unwrap_or(0)
}

#[no_mangle]
pub extern "C" fn toon_mesh_gpu_triangles(handle: u32) -> u32 {
    mesh_at_ref(handle).map(|m| m.gpu_pos.len() as u32 / 9).unwrap_or(0)
}

#[no_mangle]
pub extern "C" fn toon_mesh_gpu_vertex_count(handle: u32) -> u32 {
    mesh_at_ref(handle).map(|m| m.gpu_pos.len() as u32 / 3).unwrap_or(0)
}

#[no_mangle]
pub extern "C" fn toon_mesh_mask_ptr(handle: u32) -> u32 {
    mesh_at_ref(handle).map(|m| m.mask.as_ptr() as u32).unwrap_or(0)
}

#[no_mangle]
pub extern "C" fn toon_mesh_mask_len(handle: u32) -> u32 {
    mesh_at_ref(handle).map(|m| m.mask.len() as u32).unwrap_or(0)
}

#[no_mangle]
pub extern "C" fn toon_mesh_dirty_min(handle: u32) -> u32 {
    mesh_at_ref(handle).map(|m| m.dirty_min).unwrap_or(NONE)
}

#[no_mangle]
pub extern "C" fn toon_mesh_dirty_max(handle: u32) -> u32 {
    mesh_at_ref(handle).map(|m| m.dirty_max).unwrap_or(0)
}

#[no_mangle]
pub extern "C" fn toon_mesh_gpu_dirty_min(handle: u32) -> u32 {
    mesh_at_ref(handle).map(|m| m.gpu_dirty_min).unwrap_or(NONE)
}

#[no_mangle]
pub extern "C" fn toon_mesh_gpu_dirty_max(handle: u32) -> u32 {
    mesh_at_ref(handle).map(|m| m.gpu_dirty_max).unwrap_or(0)
}

#[no_mangle]
pub extern "C" fn toon_mesh_clear_dirty(handle: u32) {
    if let Some(mesh) = mesh_at(handle) {
        mesh.dirty_min = NONE;
        mesh.dirty_max = 0;
        mesh.gpu_dirty_min = NONE;
        mesh.gpu_dirty_max = 0;
    }
}

// ---------------------------------------------------------------------------
// C ABI — picking / queries
// ---------------------------------------------------------------------------

#[no_mangle]
pub extern "C" fn toon_mesh_raycast(
    handle: u32,
    ox: f32,
    oy: f32,
    oz: f32,
    dx: f32,
    dy: f32,
    dz: f32,
    max_t: f32,
) -> f32 {
    mesh_at(handle)
        .map(|m| m.raycast([ox, oy, oz], [dx, dy, dz], max_t))
        .unwrap_or(-1.0)
}

#[no_mangle]
pub extern "C" fn toon_mesh_last_face(handle: u32) -> u32 {
    mesh_at_ref(handle).map(|m| m.last_face).unwrap_or(0)
}

#[no_mangle]
pub extern "C" fn toon_mesh_vertices_in_sphere(
    handle: u32,
    cx: f32,
    cy: f32,
    cz: f32,
    radius: f32,
    out: *mut u32,
    capacity: u32,
) -> u32 {
    let mesh = match mesh_at(handle) {
        Some(mesh) => mesh,
        None => return 0,
    };
    mesh.collect_vertices_in_sphere([cx, cy, cz], radius);
    let count = mesh.candidates.len() as u32;
    if !out.is_null() && capacity > 0 {
        let used = count.min(capacity) as usize;
        unsafe {
            std::ptr::copy_nonoverlapping(mesh.candidates.as_ptr(), out, used);
        }
    }
    count
}

// ---------------------------------------------------------------------------
// C ABI — sculpt, masks, edit tools
// ---------------------------------------------------------------------------

#[no_mangle]
pub extern "C" fn toon_mesh_sculpt(
    handle: u32,
    kind: u32,
    cx: f32,
    cy: f32,
    cz: f32,
    radius: f32,
    strength: f32,
    hardness: f32,
    inverted: u32,
    falloff: u32,
    pressure: f32,
    sx: f32,
    sy: f32,
    sz: f32,
    has_stroke: u32,
    nx: f32,
    ny: f32,
    nz: f32,
    has_normal: u32,
) -> u32 {
    mesh_at(handle)
        .map(|m| {
            m.sculpt(
                kind,
                [cx, cy, cz],
                radius,
                strength,
                hardness,
                inverted != 0,
                falloff,
                pressure,
                [sx, sy, sz],
                [nx, ny, nz],
                has_stroke != 0,
                has_normal != 0,
            )
        })
        .unwrap_or(0)
}

#[no_mangle]
pub extern "C" fn toon_mesh_set_mask(handle: u32, values: *const f32, count: u32) -> u32 {
    if values.is_null() {
        return 0;
    }
    let mesh = match mesh_at(handle) {
        Some(mesh) => mesh,
        None => return 0,
    };
    let used = (count as usize).min(mesh.vertex_count());
    let source = unsafe { std::slice::from_raw_parts(values, used) };
    mesh.mask = vec![0.0; mesh.vertex_count()];
    mesh.mask[..used].copy_from_slice(source);
    1
}

#[no_mangle]
pub extern "C" fn toon_mesh_move_vertices(
    handle: u32,
    indices: *const u32,
    count: u32,
    dx: f32,
    dy: f32,
    dz: f32,
) -> u32 {
    if indices.is_null() || count == 0 {
        return 0;
    }
    let mesh = match mesh_at(handle) {
        Some(mesh) => mesh,
        None => return 0,
    };
    let values = unsafe { std::slice::from_raw_parts(indices, count as usize) };
    mesh.move_vertices(values, [dx, dy, dz])
}

#[no_mangle]
pub extern "C" fn toon_mesh_extrude(
    handle: u32,
    face_ids: *const u32,
    face_count: u32,
    amount: f32,
) -> u32 {
    let mesh = match mesh_at(handle) {
        Some(mesh) => mesh,
        None => return 0,
    };
    let faces = if face_ids.is_null() || face_count == 0 {
        Vec::new()
    } else {
        unsafe { std::slice::from_raw_parts(face_ids, face_count as usize) }.to_vec()
    };
    mesh.extrude_faces(&faces, amount)
}

#[no_mangle]
pub extern "C" fn toon_mesh_subdivide(handle: u32, levels: u32) -> u32 {
    mesh_at(handle).map(|m| m.subdivide(levels)).unwrap_or(0)
}

#[no_mangle]
pub extern "C" fn toon_mesh_cut(handle: u32, ox: f32, oy: f32, oz: f32, nx: f32, ny: f32, nz: f32) -> u32 {
    mesh_at(handle)
        .map(|m| m.cut_plane([ox, oy, oz], [nx, ny, nz]))
        .unwrap_or(0)
}

// ---------------------------------------------------------------------------
// C ABI — compact delta undo / redo
// ---------------------------------------------------------------------------

#[no_mangle]
pub extern "C" fn toon_delta_begin(handle: u32) -> u32 {
    mesh_at(handle).map(|m| m.begin_delta()).unwrap_or(0)
}

#[no_mangle]
pub extern "C" fn toon_delta_commit(handle: u32, id: u32) -> u32 {
    mesh_at(handle).map(|m| m.commit_delta(id)).unwrap_or(0)
}

#[no_mangle]
pub extern "C" fn toon_delta_discard(handle: u32, id: u32) {
    if let Some(mesh) = mesh_at(handle) {
        mesh.discard_delta(id);
    }
}

#[no_mangle]
pub extern "C" fn toon_delta_apply(handle: u32, id: u32, forward: u32) -> u32 {
    mesh_at(handle)
        .map(|m| m.apply_delta(id, forward != 0))
        .unwrap_or(0)
}

#[no_mangle]
pub extern "C" fn toon_delta_undo_depth(handle: u32) -> u32 {
    mesh_at_ref(handle).map(|m| m.undo.len() as u32).unwrap_or(0)
}

#[no_mangle]
pub extern "C" fn toon_delta_redo_depth(handle: u32) -> u32 {
    mesh_at_ref(handle).map(|m| m.redo.len() as u32).unwrap_or(0)
}
