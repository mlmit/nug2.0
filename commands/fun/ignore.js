const log = require('../../functions/log.js');
const { SlashCommandBuilder, MessageFlags, ActionRowBuilder, ButtonBuilder, ButtonStyle, ComponentType } = require('discord.js');
const { findFactoid, normalizeKey, MAX_KEY_LENGTH } = require('../../functions/factoids.js');
const { isIgnored, addIgnore, removeIgnore } = require('../../functions/factoidIgnore.js');

const CONFIRM_TIME_MS = 60 * 1000;

const ignoredText = key => `I'm now ignoring "${key}". Use /ignore on it again to undo.`;
const alreadyText = key => `I'm already ignoring "${key}".`;

// Asks in the channel; only the person who ran /ignore can answer
async function confirmIgnore(interaction, key) {
    const buttons = new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId('ignore-yes').setLabel('Yes, ignore it').setStyle(ButtonStyle.Danger),
        new ButtonBuilder().setCustomId('ignore-no').setLabel('Cancel').setStyle(ButtonStyle.Secondary),
    );
    const response = await interaction.reply({
        content: `${interaction.user} wants me to ignore "${key}", but I have a factoid for it. Are you sure? (The factoid is kept, but I won't say it.)`,
        components: [buttons],
        allowedMentions: { parse: [] },
        withResponse: true,
    });
    const message = response.resource.message;
    const done = content => ({ content, components: [], allowedMentions: { parse: [] } });

    let click;
    try {
        click = await message.awaitMessageComponent({
            componentType: ComponentType.Button,
            time: CONFIRM_TIME_MS,
            filter: async (button) => {
                if (button.user.id === interaction.user.id) return true;
                await button.reply({ content: 'Only the person who ran /ignore can answer that.', flags: MessageFlags.Ephemeral })
                    .catch(err => log.error('factoid', 'Error refusing /ignore button', err));
                return false;
            },
        });
    } catch (error) {
        if (error.code !== 'InteractionCollectorError') throw error;
        await interaction.editReply(done(`No answer, so I'm not ignoring "${key}".`));
        return;
    }

    if (click.customId !== 'ignore-yes') {
        await click.update(done(`OK, I'm not ignoring "${key}".`));
        return;
    }
    const added = await addIgnore(key, interaction.user.id);
    if (added) log.info('factoid', `Key ignored by ${interaction.user.username} (${interaction.user.id})`);
    await click.update(done(added ? ignoredText(key) : alreadyText(key)));
}

module.exports = {
    data: new SlashCommandBuilder()
        .setName('ignore')
        .setDescription('Stop the bot storing or saying a factoid; run again to undo')
        .addStringOption(option =>
            option.setName('key')
                .setDescription('The word or phrase to ignore (or stop ignoring)')
                .setMaxLength(MAX_KEY_LENGTH)
                .setRequired(true)),
    async execute(interaction) {
        // Same clean-up as chat messages get, so the list matches what people type
        const key = normalizeKey(interaction.options.getString('key'));
        try {
            if (!key) {
                return await interaction.reply({ content: 'Give me a word or phrase to ignore.', flags: MessageFlags.Ephemeral });
            }

            if (await removeIgnore(key)) {
                log.info('factoid', `Key un-ignored by ${interaction.user.username} (${interaction.user.id})`);
                return await interaction.reply({ content: `I'm no longer ignoring "${key}".`, allowedMentions: { parse: [] } });
            }

            const factoid = await findFactoid(key);
            // '\N' is a NULL left over from the original export, which the bot never says
            if (factoid && factoid.factoid_value.trim() !== '\\N') {
                return await confirmIgnore(interaction, key);
            }

            const added = await addIgnore(key, interaction.user.id);
            if (added) log.info('factoid', `Key ignored by ${interaction.user.username} (${interaction.user.id})`);
            await interaction.reply({ content: added ? ignoredText(key) : alreadyText(key), allowedMentions: { parse: [] } });
        } catch (error) {
            log.error('factoid', 'Error updating the ignore list', error);
            const failure = { content: 'Something went wrong updating the ignore list.', flags: MessageFlags.Ephemeral };
            await (interaction.replied ? interaction.followUp(failure) : interaction.reply(failure));
        }
    },
};
