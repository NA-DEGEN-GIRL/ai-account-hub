# Prompt examples by task

Use the closest slug to organize the prompt and any asset manifest. Put the slug in the brief only if it helps. The Hub takes the brief in `prompt`. The examples below are separate fictional briefs. Reuse their structure without importing their subject matter into a user's request.

- [Generate](#generate) covers descriptive prompts and reference-guided creation.
- [Edit](#edit) covers changes to an existing target.
- [Adapt to the destination](#adapt-to-the-destination) covers web, game, wireframe and identity design constraints.

## Generate

### photorealistic-natural

> An editorial photograph of a bicycle mechanic setting a spoke wrench on a wheel. Frame the hands, tool and rim at workbench height, with the hub just out of focus. Show the reflection of the workshop window in brushed steel and the fine grease marks on the fingertips. Keep the grip physically plausible and the light soft.

Check the tool's contact with the spoke and the direction of the shadows.

### product-mockup

> Photograph one folded linen apron for a catalog. A shallow overhead view should show the pocket seam and the weave across the fold. Use broad diffuse light and a quiet neutral surface. Keep both ties inside the crop. Preserve the small woven square label exactly as shown in Image 1, the product reference.

Use `referenceImages` when the supplied product guides a new setup. Use an edit when the existing shot itself must survive.

### ui-mockup

> Create a production-fidelity mobile screen for a library's hold queue. Put “My holds” above two book rows. The first has “Ready for pickup” and the second has “3 ahead”. Give each row a quiet place for its pickup branch. Keep the entire screen visible straight on with legible type and no device surround.

Inspect the visual hierarchy, touch areas and spelling at phone scale.

### infographic-diagram

> Design a vertical return-by-mail infographic for customers. Use three numbered illustrations in a single reading column, joined by downward arrows. The exact captions, in order, are “Pack the item”, “Attach the label” and “Drop it off”. Keep captions beside their own illustration and use only these three steps.

### scientific-educational

> Make a classroom diagram of a lunar eclipse for middle-school students. Show the Sun, Earth and Moon in that order, with the Moon inside Earth's central shadow. Light rays travel away from the Sun. Label “Sun”, “Earth”, “Moon” and “Umbra”, each once. Add “Not to scale” below the diagram. Leave clear space for all leader lines.

Check the ordering and where each label terminates before delivery.

### ads-marketing

> Produce a portrait poster for a neighborhood repair café aimed at first-time visitors. Show a close-up of a repaired fabric tear with warm, tactile stitching. Place the single inviting headline “Bring it back to life” in a clear area above the repair. Keep the seam visible and omit additional copy.

### productivity-visual

> Create one widescreen operations slide titled “Orders shipped”. Show three bars on a common zero baseline in chronological order. Pair “Jan” with “120”, “Feb” with “180”, and “Mar” with “150”. Put the values above the bars and use a single restrained accent for February. Keep ample room around the chart and use no secondary graphic.

Check both the digits and the relative heights. Do not invent sources or values when adapting a data brief.

### logo-brand

> Explore an original monochrome symbol for an audio archive. Fold a single continuous tape loop into the outline of a small open book. Use broad strokes, simple counters and enough white around the symbol to judge it at favicon size. Present one flat mark on a plain field, without a product mockup or additional lettering.

A bitmap can communicate a concept. Deliver an editable vector when the user requests one using the project's native design workflow.

### illustration-story

> A wordless three-panel picture-book scene in colored pencil. In the first panel a small tortoise notices an overturned flowerpot. In the second it pushes the rim. In the third it shelters underneath. Keep the tortoise's three shell markings, the pot's chipped lip and the garden viewpoint consistent. Give each panel a clear action.

### stylized-concept

> An isometric miniature of a tide-powered mill, built like a painted wooden model. Show the wheel meeting the water, the side wall and the sloped roof from one raised viewpoint. Use softly worn paint along corners and short midday shadows so the mechanism reads at small size.

### historical-scene

> Illustrate a street in Edo in the early nineteenth century. Show a shopfront from the viewpoint of a pedestrian, with period timber construction, noren curtains and hand-carried bundles. Keep materials, street surfaces and clothing appropriate to the setting. Exclude electrical fittings, modern signage and motor traffic.

Verify date-sensitive details against the supplied sources when historical accuracy matters. Identify uncertain reconstructions.

## Edit

Keep the input positions in these examples aligned with actual files. For Hub edits use `images` with the target first. For a new Hub composition that only borrows a style or character, use `image_generate` with the relevant `referenceImages`. Map the same roles to the native interface for native work.

### text-localization

> In Image 1 replace “Sortie” with “Exit” and “Quai 4” with “Platform 4”. Preserve the sign's border, arrows, perspective, type weight, letter color and row spacing. Fit the longer second phrase within its existing panel. Leave all other text unchanged.

### identity-preserve

> In Image 1 replace the seated musician's jacket with the jacket from Image 2. Keep the musician's face, expression, hairline, hands, build and pose fixed. Match the new sleeves to the bent elbows and preserve the violin, chair and window light. Borrow only the garment from Image 2.

### precise-object-edit

> Remove just the yellow cable crossing the lower edge of Image 1. Continue the existing wood grain across the cleared strip and retain the neighboring black cord, plug, framing and exposure.

If the user supplies a mask, identify the same region in words and check the unchanged boundary.

### lighting-weather

> Change Image 1 from a bright afternoon to the blue light immediately after sunset. Adjust the sky, reflections and shadows consistently. Keep the view, architecture, street furniture and people in their exact positions. Leave the pavement dry.

### background-extraction

> Isolate the wire basket in Image 1 on a genuinely transparent background. Preserve the thin wires, interior openings, curved rim and existing highlights. Clear the background between every wire and remove the floor shadow. Keep the subject's original color and complete perimeter.

Request `background: "transparent"` in the tool as well. Inspect openings and the outer contour over both black and white.

### style-transfer

> Redraw Image 1 in the two-tone woodcut treatment shown in Image 2. Borrow the tapered cuts, ink texture and limited palette. Preserve the bridge, shoreline, framing and relative proportions from Image 1. Keep scenery and lettering from Image 2 out of the result.

### compositing

> Place the copper kettle from Image 2 on the empty trivet in Image 1. Match the tabletop perspective and the light entering from the window. Seat the base on the trivet and let the foreground bowl obscure the correct part of the kettle. Preserve the rest of the kitchen and the original crop.

### sketch-to-render

> Turn the pavilion sketch in Image 1 into a realistic architectural rendering. Use the timber and translucent roof finishes in Image 2. Respect the drawing's vanishing points, post count, roof pitch and footprint. Keep the open bays unobstructed and preserve the original viewpoint.

## Adapt to the destination

| Asset | Useful directions to add when the brief calls for them | Inspect in context |
| --- | --- | --- |
| Web hero or article cover | “Keep the horizon below the actual headline area. Retain the focal figure in both wide and narrow crops. The site draws the headline.” | Preview responsive crops and copy contrast. |
| Section illustration | “Use the supplied line weight and color swatches. Fit the subject in the middle of the card with clear padding.” | Compare adjacent cards at their rendered sizes. |
| Game environment | “Use the gameplay camera angle. Separate walkable ground, cover and distant skyline by value.” | Check the action area and silhouette readability. |
| Character or sprite set | “Keep the approved silhouette, outfit, scale, baseline and light direction. Change only the gesture in this variant.” | Compare anchors across frames and check real alpha. |
| Inventory icon | “One painted compass, full outline visible, wide clear margin, distinguishable needle at 32 pixels.” | Test contrast on the actual slot background. |
| Repeating texture | “Top-down mossy slate. Match opposite edges, avoid a central landmark and use even diffuse light.” | Preview a three-by-three repeat for seams and obvious clusters. |
| Desktop wireframe | “Low-fidelity grayscale booking screen. Place the search row above the results list and a persistent summary next to it. Use simple placeholders for imagery.” | Confirm every required section and reading order. |
| Mobile flow | “Show three equally sized portrait wireframes for destination, date choice and confirmation. Preserve the location of the primary action.” | Check each state and the transition between them. |
| Monogram or wordmark | “Set the exact letters ‘RQ’ as one interlocking mark. Keep both counters open and maintain even stroke width.” | Check spelling, legibility and negative space at small scale. |
