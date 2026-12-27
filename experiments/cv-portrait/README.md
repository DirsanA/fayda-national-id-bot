# Traditional CV portrait cutout benchmark

This is an isolated experiment. It does not change the Telegram renderer or any production workflow and uses no AI, machine learning, pretrained model, external API, or new dependency.

The runner compares a snapshot of the current `isolateSubjectClean` implementation with a multi-edge, adaptive color-distance flood-fill prototype. It saves the original, binary mask, feathered transparent PNG, solid-color composite checks, and template previews separately so edge and alpha failures can be inspected.

## Samples

Add authorized portraits locally under:

```text
experiments/cv-portrait/samples/white/
experiments/cv-portrait/samples/colored/
experiments/cv-portrait/samples/indoor/
experiments/cv-portrait/samples/outdoor/
```

Use the same source portraits for both methods. Samples and result files are Git-ignored. At least one image per category is required; several different people/backgrounds per category are preferable.

## Run

```powershell
node experiments/cv-portrait/benchmark.mjs
```

Outputs go to `experiments/cv-portrait/results/`. Review cutouts and template composites for hair, ears, neck, shoulders, clothing, retained patches, holes, halos, and color fringing. The CSV contains timing and alpha statistics; those statistics are not accuracy scores. There are no labeled masks in the project, so accuracy must be assessed visually.

The CV method is a prototype and stays out of production until it has been evaluated on the authorized sample set. Traditional color segmentation cannot reliably separate a person from a background with similar colors or heavy texture; this limitation must be considered when reviewing results.
