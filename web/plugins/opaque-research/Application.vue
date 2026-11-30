<script setup lang="ts">
// An application as the player reads it (docs/design/gameplay.md §14.7): what it aims at, its four sections and the
// review, the sentences picked from the static texts by its tags and seed. The same one on the temple's list, under a
// project running on it and in its final report (user 2026-11-30: "在研项目点开也要能看见原始的申请书").
import { computed } from 'vue';
import type { OpaqueApplication, OpaqueTexts } from '../../../src/shared/api';
import { useGame } from '../../core/game';
import { groupAim, pick, placeholders, reviewer, SECTIONS } from './texts';

const props = defineProps<{ application: OpaqueApplication; texts: OpaqueTexts }>();
const game = useGame('opaque-research');
const t = (key: string, vars?: Record<string, string | number>) => game.t(key, vars);
const names = computed(() => placeholders(props.application, props.texts, t, game.t(`tier:${props.application.tier}`)));
const fill = (key: string) => t(key, names.value);
const aim = computed(() => groupAim(props.application.group, props.texts, t));
const paragraphs = computed(() =>
	SECTIONS.map((s) => ({ section: s, lines: pick(props.application, props.texts, s, s === 'method' ? 2 : 1).map(fill) })),
);
const review = computed(() => pick(props.application, props.texts, 'review', 2).map(fill));
</script>

<template>
	<div class="application">
		<p class="aim">
			<b>{{ game.t(application.promise ? 'Aim: likely to {aim}' : 'Aim: groundwork to {aim}, no breakthrough promised', { aim }) }}</b>
		</p>
		<div v-for="p in paragraphs" :key="p.section">
			<h4>{{ game.t(`section:${p.section}`) }}</h4>
			<p v-for="(l, i) in p.lines" :key="i">{{ l }}</p>
		</div>
		<div class="review">
			<h4>{{ game.t('Review') }} · {{ game.t(reviewer(application, texts)) }}</h4>
			<p v-for="(l, i) in review" :key="i">{{ l }}</p>
			<p>
				<b>{{ game.t('Rate {rate}', { rate: `${Math.round(application.rate * 100)}%` }) }}</b>
			</p>
		</div>
	</div>
</template>

<style scoped>
.application h4 {
	margin: 8px 0 2px;
}

.application p {
	margin: 2px 0;
}

.review {
	margin-top: 6px;
	padding-top: 4px;
	border-top: 1px dashed var(--border);
}
</style>
