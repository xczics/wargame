<script setup lang="ts">
// Opaque research on the research page, under the research queue and like it (user 2026-11-30: "这里只放进度条，跟上面
// 保持一致"): the projects under way, each a progress bar; what they won shows on its own (Bonuses.vue).
import { computed, watchEffect } from 'vue';
import type { OpaqueStatus } from '../../../src/shared/api';
import { literal } from '../../../src/shared/i18n';
import { useGame } from '../../core/game';
import Icon from '../../widgets/Icon.vue';
import Line from '../../widgets/Line.vue';

const game = useGame('opaque-research');
const status = computed(() => game.view('opaque-research.status') as OpaqueStatus | null);
const projects = computed(() => status.value?.projects ?? []);
watchEffect(() => {
	for (const p of projects.value) game.refreshAt(p.endsAt);
});
</script>

<template>
	<section class="card">
		<h3><Icon icon="taiji" /> {{ game.t('Opaque research') }}</h3>
		<p v-if="!status?.unlocked" class="muted">{{ game.t('Research projects are approved at the Shuangqing Temple in your capital.') }}</p>
		<p v-else-if="!projects.length" class="muted">{{ game.t('No projects under way: approve one at the Shuangqing Temple.') }}</p>
		<Line
			v-for="p in projects"
			:key="p.id"
			:line="{
				text: literal(`${game.t(p.heroName)} · ${game.t(`tier:${p.tier}`)}`),
				startedAt: p.startedAt,
				endsAt: p.endsAt,
			}"
		/>
	</section>
</template>
