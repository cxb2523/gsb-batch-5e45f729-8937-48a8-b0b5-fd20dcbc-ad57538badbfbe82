# Offset

### Usage

1. The user chooses the mesh to offset clicking to the dedicated button
2. The button opens an input and a button
3. The user chooses the offset to add to the mesh
4. The user clicks the button
5. The system applies the offset to the mesh

### How offset works

When the user chooses the mesh, the system takes the uuid of the selected mesh and searches the mesh object in the scene object through the function `findById`. The selected mesh is exported as an ASCII STL and sent, together with the offset value, to the `/offset` endpoint. The server moves every vertex along the normalized sum of the normals of the faces that share it (`newPosition = vertex + offset * normal`), then returns the new geometry which is converted into a THREE.Mesh.

The new mesh is named `Offset <name of the source mesh>` and added to the scene root, next to the imported models.

### Input validation

The offset input is validated before any request is sent (`isValidOffset`). An empty value, a whitespace-only value, a non-numeric value or the value `1` (which means "no offset") are ignored: no request is made, no mesh is created and the existing model is never altered.

### Replacing a previous offset

Applying an offset when an `Offset <name>` mesh already exists removes the previous offset mesh first and disposes its geometry and material, then adds the new one. Repeating the operation therefore never accumulates objects or leaks GPU memory, and the scene always keeps a single offset mesh per source model.

### Rapid consecutive operations

Each request gets an increasing id and only the result of the latest request is applied to the scene. If the user changes the offset and clicks again while a previous request is still running, the stale response is discarded when it arrives, so the final view always matches the last action. The loading indicator is shown while at least one request is in flight and hidden as soon as the last one settles, including on errors, so it can never get stuck or flash.

### Interaction with clipping

The offset mesh is clippable exactly like the imported meshes. If a clipping is active when an offset is applied, the component emits a `precise:geometry-changed` event; the clipping tools rebuild the section from the current geometry so the colored cut surface stays aligned with the latest shape instead of piercing the offset model.
