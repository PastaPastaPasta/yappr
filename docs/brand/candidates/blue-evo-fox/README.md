# blue-evo-fox

A cobalt-blue Yappr fox using the existing fox trace and lowercase wordmark geometry.
The outer silhouette stays cobalt `#2563EB` with deep blue `#1D4ED8` contour detail,
while the Evo-purple `#7347FF` accent is placed inside the fox as a restrained fur-shadow
shape. The muzzle is cream `#FFF4E4`, with pale-blue shading `#DCE7FF` and indigo
`#172554` facial details.

Light surfaces use the cobalt wordmark. Dark surfaces use pale sky blue. The full app
tile is opaque pale cream `#FFF4E4`, with the fox subject centered as required by the
brand asset pipeline. Mobile and web outputs are generated from this folder with
`npm run brand -- --use blue-evo-fox`.

The candidate keeps the existing trace geometry, favicon construction, wordmark paths,
view boxes, and baseline. The revision moves the purple from the outer lower edge into
the internal fox shading while preserving the cobalt outer contour.
